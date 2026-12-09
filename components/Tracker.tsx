"use client";

import dynamic from "next/dynamic";

import { BarcodeFormat, DecodeHintType } from "@zxing/library";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import type { BrowserMultiFormatReader } from "@zxing/browser";

import { googleMapsUrl } from "../lib/maps";

export type DeliveryType = "Unknown" | "Residential" | "Business";

export type PackageItem = {
  id: string;
  barcode: string;
  description: string;
  brand?: string;
  tapeColor?: string;
  size?: string;
  truckLocation?: string;
  deadline?: string;
};

export type Stop = {
  id: string;
  name: string;
  address: string;
  // Kept for compatibility with older locally saved RoutePin data.
  barcode: string;
  lat: number;
  lng: number;
  createdAt: number;
  description: string;
  packages: PackageItem[];
  deliveryType: DeliveryType;
};

type FedExDetails = {
  address: string;

  name: string;

  postalCode: string;

  weight: string;

  references: string[];
  deliveryType: DeliveryType;
};

type AddressSuggestion = {
  id: string;

  label: string;

  prediction: any;
};

const MapView = dynamic(() => import("./MapView"), {
  ssr: false,

  loading: () => <div className="map-loading">Preparing your map…</div>,
});

const STORAGE_KEY = "routepin-stops-v1";

declare global {
  interface Window {
    google?: any;

    __routepinGooglePromise?: Promise<any>;
  }
}

/**

 * Loads Google Places once and reuses the in-flight request.

 * Polls for importLibrary rather than assuming script.onload

 * means the Google Maps API is ready.

 */

function loadGooglePlaces(): Promise<any> {
  if (typeof window === "undefined") {
    return Promise.reject(new Error("Google Places requires a browser."));
  }

  if (window.google?.maps?.importLibrary) {
    return window.google.maps.importLibrary("places");
  }

  if (window.__routepinGooglePromise) {
    return window.__routepinGooglePromise;
  }

  const key = process.env.NEXT_PUBLIC_GOOGLE_MAPS_API_KEY;

  if (!key) {
    return Promise.reject(
      new Error("Missing NEXT_PUBLIC_GOOGLE_MAPS_API_KEY."),
    );
  }

  window.__routepinGooglePromise = new Promise((resolve, reject) => {
    let settled = false;

    let timeoutId: number | undefined;

    let pollId: number | undefined;

    const cleanup = () => {
      if (timeoutId !== undefined) {
        window.clearTimeout(timeoutId);
      }

      if (pollId !== undefined) {
        window.clearInterval(pollId);
      }
    };

    const fail = (error: Error) => {
      if (settled) return;

      settled = true;

      cleanup();

      window.__routepinGooglePromise = undefined;

      reject(error);
    };

    const finish = async () => {
      if (settled) return;

      if (!window.google?.maps?.importLibrary) {
        return;
      }

      try {
        const places = await window.google.maps.importLibrary("places");

        if (settled) return;

        settled = true;

        cleanup();

        resolve(places);
      } catch (error) {
        fail(
          error instanceof Error
            ? error
            : new Error("Google Places initialization failed."),
        );
      }
    };

    const existingScript = document.querySelector(
      'script[data-routepin-google="true"]',
    ) as HTMLScriptElement | null;

    const script = existingScript ?? document.createElement("script");

    if (!existingScript) {
      script.dataset.routepinGoogle = "true";

      script.src =
        "https\://maps.googleapis.com/maps/api/js" +
        `?key=${encodeURIComponent(key)}` +
        "&v=weekly&loading=async";

      script.async = true;

      script.defer = true;
    }

    timeoutId = window.setTimeout(() => {
      fail(
        new Error(
          "Google Maps timed out. Check the Console for Google Maps API errors.",
        ),
      );
    }, 20000);

    pollId = window.setInterval(() => {
      if (window.google?.maps?.importLibrary) {
        void finish();
      }
    }, 100);

    script.addEventListener(
      "error",

      () => {
        fail(
          new Error(
            "Google Maps script failed to load. Check your API key and website restrictions.",
          ),
        );
      },

      { once: true },
    );

    if (!existingScript) {
      document.head.appendChild(script);
    }

    void finish();
  });

  return window.__routepinGooglePromise;
}

function parseFedExPayload(raw: string): FedExDetails | null {
  if (!raw.includes("[)>")) return null;

  const fields = raw

    .split(/[\x1d\x1e\x1c]/)

    .map((value) => value.trim())

    .filter(Boolean);

  const postalField = fields.find((value) =>
    /^02[A-Z]\d[A-Z]\s?\d[A-Z]\d$/i.test(value),
  );

  const postalCode = postalField
    ? postalField

        .slice(2)

        .replace(/\s+/g, "")

        .toUpperCase()

        .replace(/^(.{3})(.{3})$/, "$1 $2")
    : "";

  const markerIndex = fields.findIndex((value) => value === "N");

  let address = "";

  let name = "";

  if (markerIndex >= 0) {
    const afterMarker = fields.slice(markerIndex + 1);

    const street = afterMarker[0] ?? "";

    const city = afterMarker[1] ?? "";

    const province = afterMarker[2] ?? "";

    const recipient = afterMarker[3] ?? "";

    if (street && city && /^[A-Z]{2}$/i.test(province) && recipient) {
      address = [
        street,

        city,

        `${province.toUpperCase()}${postalCode ? ` ${postalCode}` : ""}`,

        "Canada",
      ].join(", ");

      name = recipient;
    }
  }

  const weight =
    fields.find((value) => /^\d+(?:\.\d+)?\s?(?:LB|KG)$/i.test(value)) ?? "";

  const references = fields.filter((value) =>
    /^(?:10Z|12Z|18Z|31Z|32Z|34Z)/i.test(value),
  );

  // Only trust an explicit, standalone classification in the decoded payload.
  // Most FedEx labels do not expose this field in the decoded address data.
  const typeField = fields
    .map((value) => value.trim().toUpperCase())
    .find((value) =>
      /^(RESIDENTIAL|RESI|BUSINESS|COMMERCIAL|MIXED|UNKNOWN)$/.test(value),
    );
  const deliveryType: DeliveryType =
    typeField === "RESIDENTIAL" || typeField === "RESI"
      ? "Residential"
      : typeField === "BUSINESS" || typeField === "COMMERCIAL"
        ? "Business"
        : "Unknown";

  if (!address && !weight && references.length === 0 && !typeField) {
    return null;
  }

  return { address, name, postalCode, weight, references, deliveryType };
}

function normalizeStop(stop: any): Stop {
  const legacyBarcode = typeof stop.barcode === "string" ? stop.barcode : "";
  const legacyDescription =
    typeof stop.description === "string" ? stop.description : "";
  const savedPackages = Array.isArray(stop.packages)
    ? stop.packages
        .filter((item: any) => item && typeof item === "object")
        .map((item: any, index: number) => ({
          id:
            typeof item.id === "string"
              ? item.id
              : `${stop.id ?? "stop"}-package-${index}`,
          barcode: typeof item.barcode === "string" ? item.barcode : "",
          description:
            typeof item.description === "string" ? item.description : "",
          brand: typeof item.brand === "string" ? item.brand : "",
          tapeColor: typeof item.tapeColor === "string" ? item.tapeColor : "",
          size: typeof item.size === "string" ? item.size : "",
          truckLocation:
            typeof item.truckLocation === "string" ? item.truckLocation : "",
          deadline: typeof item.deadline === "string" ? item.deadline : "",
        }))
    : [];
  const packages: PackageItem[] = savedPackages.length
    ? savedPackages
    : [
        {
          id: `${stop.id ?? "stop"}-package-legacy`,
          barcode: legacyBarcode,
          description: legacyDescription,
          brand: "",
          tapeColor: "",
          size: "",
          truckLocation: "",
          deadline: "",
        },
      ];

  return {
    ...stop,
    id: typeof stop.id === "string" ? stop.id : crypto.randomUUID(),
    description: legacyDescription,
    name: typeof stop.name === "string" ? stop.name : "",
    address: typeof stop.address === "string" ? stop.address : "",
    barcode: legacyBarcode,
    lat: Number(stop.lat),
    lng: Number(stop.lng),
    createdAt: Number(stop.createdAt) || Date.now(),
    packages,
    deliveryType:
      stop.deliveryType === "Residential" || stop.deliveryType === "Business"
        ? stop.deliveryType
        : "Unknown",
  };
}

function normalizeAddressText(value: string): string {
  return value
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/\bstreet\b/g, "st")
    .replace(/\bavenue\b/g, "ave")
    .replace(/\broad\b/g, "rd")
    .replace(/\bdrive\b/g, "dr")
    .replace(/\bboulevard\b/g, "blvd")
    .replace(/\bcrescent\b/g, "cres")
    .replace(/\bcourt\b/g, "ct")
    .replace(/\bterrace\b/g, "ter")
    .replace(/\blane\b/g, "ln")
    .replace(/\bhighway\b/g, "hwy")
    .replace(/\bnorth\b/g, "n")
    .replace(/\bsouth\b/g, "s")
    .replace(/\beast\b/g, "e")
    .replace(/\bwest\b/g, "w")
    .replace(/[.,#]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function sameDeliveryAddress(first: string, second: string): boolean {
  const a = normalizeAddressText(first);
  const b = normalizeAddressText(second);
  if (!a || !b) return false;
  if (a === b) return true;

  const partsA = first
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean);
  const partsB = second
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean);
  const streetA = normalizeAddressText(partsA[0] ?? "");
  const streetB = normalizeAddressText(partsB[0] ?? "");
  const numberA = streetA.match(/^\d+[a-z]?/)?.[0] ?? "";
  const numberB = streetB.match(/^\d+[a-z]?/)?.[0] ?? "";
  if (numberA && numberB && numberA !== numberB) return false;

  const postalPattern = /[a-z]\d[a-z]\s?\d[a-z]\d/i;
  const postalA =
    first.match(postalPattern)?.[0].replace(/\s/g, "").toLowerCase() ?? "";
  const postalB =
    second.match(postalPattern)?.[0].replace(/\s/g, "").toLowerCase() ?? "";
  if (postalA && postalB && postalA !== postalB) return false;

  const tokensA = streetA
    .split(" ")
    .filter((token) => token && token !== numberA);
  const tokensB = streetB
    .split(" ")
    .filter((token) => token && token !== numberB);
  if (!tokensA.length || !tokensB.length) return false;
  const overlap = tokensA.filter((token) => tokensB.includes(token)).length;
  if (overlap / Math.max(tokensA.length, tokensB.length) < 0.65) return false;

  const cityA = normalizeAddressText(partsA[1] ?? "");
  const cityB = normalizeAddressText(partsB[1] ?? "");
  if (cityA && cityB && cityA !== cityB && !(postalA && postalA === postalB))
    return false;
  return true;
}

function packagesForStop(stop: Stop): PackageItem[] {
  if (Array.isArray(stop.packages) && stop.packages.length)
    return stop.packages;
  return [
    {
      id: `${stop.id}-package-legacy`,
      barcode: stop.barcode ?? "",
      description: stop.description ?? "",
    },
  ];
}

const BRAND_COLORS: Record<string, string> = {
  Walmart: "#2563eb",
  "Hello Fresh": "#16a34a",
  "Pet Valu": "#8b5cf6",
  Treatsmart: "#dc2626",
  Tires: "#111827",
};

function packageSummary(item: PackageItem): string {
  return [
    item.tapeColor ? `${item.tapeColor} tape` : "",
    item.size ? `${item.size} size` : "",
    item.truckLocation,
    item.description,
  ]
    .filter(Boolean)
    .join(" · ");
}

function earliestStopDeadline(stop: Stop): string {
  const deadlines = packagesForStop(stop)
    .map((item) => item.deadline)
    .filter((value): value is string => Boolean(value))
    .sort();
  return deadlines[0] ?? "";
}

function deadlineTimestamp(value: string, baseDate = new Date()): number {
  const [hours, minutes] = value.split(":").map(Number);
  const date = new Date(baseDate);
  date.setHours(hours, minutes, 0, 0);
  return date.getTime();
}

async function resolveWithGooglePlaces(
  address: string,
): Promise<{ address: string; lat: number; lng: number } | null> {
  try {
    const places = await loadGooglePlaces();
    const response =
      await places.AutocompleteSuggestion.fetchAutocompleteSuggestions({
        input: address,
        includedRegionCodes: ["ca"],
      });
    const prediction = response.suggestions?.find(
      (item: any) => item.placePrediction,
    )?.placePrediction;
    if (!prediction) return null;

    const place = prediction.toPlace();
    await place.fetchFields({ fields: ["formattedAddress", "location"] });
    const formattedAddress =
      place.formattedAddress || prediction.text?.toString() || "";
    const location = place.location;
    if (
      !formattedAddress ||
      !location ||
      typeof location.lat !== "function" ||
      typeof location.lng !== "function" ||
      !sameDeliveryAddress(address, formattedAddress)
    )
      return null;

    const lat = location.lat();
    const lng = location.lng();
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
    return { address: formattedAddress, lat, lng };
  } catch (error) {
    console.warn("Google Places address lookup failed; using fallback:", error);
    return null;
  }
}

export default function Tracker() {
  const [stops, setStops] = useState<Stop[]>([]);

  const [completed, setCompleted] = useState<Stop[]>([]);

  const [barcode, setBarcode] = useState("");

  const [address, setAddress] = useState("");

  const [name, setName] = useState("");

  const [description, setDescription] = useState("");
  const [brand, setBrand] = useState("");
  const [tapeColor, setTapeColor] = useState("");
  const [packageSize, setPackageSize] = useState("");
  const [truckLocation, setTruckLocation] = useState("");
  const [deadline, setDeadline] = useState("");

  const [busy, setBusy] = useState(false);

  const [message, setMessage] = useState("");

  const [scannerOpen, setScannerOpen] = useState(false);

  const [showCompleted, setShowCompleted] = useState(false);
  const [stopSearch, setStopSearch] = useState("");

  const [suggestions, setSuggestions] = useState<AddressSuggestion[]>([]);

  const [suggestionsOpen, setSuggestionsOpen] = useState(false);

  const [placesReady, setPlacesReady] = useState(false);

  const [optimizing, setOptimizing] = useState(false);

  const selectedPlaceRef = useRef<{
    address: string;

    lat: number;

    lng: number;
  } | null>(null);

  const placesSessionRef = useRef<any>(null);

  const suggestionRequestRef = useRef(0);

  const videoRef = useRef<HTMLVideoElement>(null);

  const readerRef = useRef<BrowserMultiFormatReader | null>(null);

  const controlsRef = useRef<{ stop: () => void } | null>(null);

  const hasScannedRef = useRef(false);

  const scannerStartingRef = useRef(false);
  const [cameraZoom, setCameraZoom] = useState(1);
  const [cameraZoomRange, setCameraZoomRange] = useState<{
    min: number;
    max: number;
    step: number;
  } | null>(null);
  const cameraTrackRef = useRef<MediaStreamTrack | null>(null);

  const changeCameraZoom = async (nextZoom: number) => {
    const track = cameraTrackRef.current;
    if (!track || !cameraZoomRange) return;
    const zoom = Math.min(
      cameraZoomRange.max,
      Math.max(cameraZoomRange.min, nextZoom),
    );
    try {
      await track.applyConstraints({ advanced: [{ zoom } as any] });
      setCameraZoom(zoom);
    } catch {
      setMessage("Camera zoom is not supported on this device.");
    }
  };

  const configureCamera = async (video: HTMLVideoElement) => {
    const track =
      video.srcObject instanceof MediaStream
        ? video.srcObject.getVideoTracks()[0]
        : undefined;
    if (!track) return;
    cameraTrackRef.current = track;
    const capabilities = track.getCapabilities?.() as any;
    if (!capabilities) return;
    // Browsers may ignore focus controls, so keep these enhancements optional.
    if (
      Array.isArray(capabilities.focusMode) &&
      capabilities.focusMode.includes("continuous")
    ) {
      try {
        await track.applyConstraints({
          advanced: [{ focusMode: "continuous" } as any],
        });
      } catch {
        /* unsupported */
      }
    }
    if (
      capabilities.zoom &&
      Number.isFinite(capabilities.zoom.min) &&
      Number.isFinite(capabilities.zoom.max)
    ) {
      const range = capabilities.zoom;
      const current = (track.getSettings() as any).zoom ?? range.min;
      setCameraZoomRange({
        min: range.min,
        max: range.max,
        step: range.step || 0.1,
      });
      setCameraZoom(current);
    } else {
      setCameraZoomRange(null);
    }
  };

  // Restore saved stops from local storage.

  useEffect(() => {
    try {
      const saved = localStorage.getItem(STORAGE_KEY);

      if (saved) {
        const parsed = JSON.parse(saved);

        setStops(
          Array.isArray(parsed.stops) ? parsed.stops.map(normalizeStop) : [],
        );

        setCompleted(
          Array.isArray(parsed.completed)
            ? parsed.completed.map(normalizeStop)
            : [],
        );
      }
    } catch {
      // Ignore malformed local data.
    }
  }, []);

  // Persist stop changes.

  useEffect(() => {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify({ stops, completed }));
    } catch {
      // Storage may be unavailable.
    }
  }, [stops, completed]);

  // Initialize Google Places.

  useEffect(() => {
    let cancelled = false;

    loadGooglePlaces()
      .then(() => {
        if (!cancelled) setPlacesReady(true);
      })

      .catch((error) => {
        console.error("Google Places initialization failed:", error);

        if (!cancelled) {
          setMessage(
            error instanceof Error
              ? error.message
              : "Google Places could not be initialized.",
          );
        }
      });

    return () => {
      cancelled = true;
    };
  }, []);

  // Fetch autocomplete suggestions while typing.

  useEffect(() => {
    const query = address.trim();

    const requestId = ++suggestionRequestRef.current;

    if (
      !placesReady ||
      !suggestionsOpen ||
      query.length < 3 ||
      selectedPlaceRef.current?.address === query
    ) {
      setSuggestions([]);

      return;
    }

    const timer = window.setTimeout(async () => {
      try {
        const places = await loadGooglePlaces();

        if (requestId !== suggestionRequestRef.current) {
          return;
        }

        if (!placesSessionRef.current) {
          placesSessionRef.current = new places.AutocompleteSessionToken();
        }

        const response =
          await places.AutocompleteSuggestion.fetchAutocompleteSuggestions({
            input: query,

            includedRegionCodes: ["ca"],

            sessionToken: placesSessionRef.current,
          });

        if (requestId !== suggestionRequestRef.current) {
          return;
        }

        setSuggestions(
          (response.suggestions ?? [])

            .filter((item: any) => item.placePrediction)

            .slice(0, 5)

            .map((item: any) => ({
              id: [
                item.placePrediction.placeId,

                item.placePrediction.text?.toString(),
              ].join("-"),

              label: item.placePrediction.text?.toString() ?? "",

              prediction: item.placePrediction,
            })),
        );
      } catch (error) {
        console.error("Google Places autocomplete failed:", error);

        if (requestId === suggestionRequestRef.current) {
          setSuggestions([]);

          setMessage(
            error instanceof Error
              ? `Address suggestions failed: ${error.message}`
              : "Address suggestions could not be loaded.",
          );
        }
      }
    }, 450);

    return () => window.clearTimeout(timer);
  }, [address, placesReady, suggestionsOpen]);

  const selectSuggestion = async (suggestion: AddressSuggestion) => {
    try {
      setBusy(true);

      setMessage("Loading selected address…");

      setSuggestionsOpen(false);

      setSuggestions([]);

      const place = suggestion.prediction.toPlace();

      await place.fetchFields({
        fields: ["formattedAddress", "location"],
      });

      const location = place.location;

      const formattedAddress = place.formattedAddress || suggestion.label;

      if (
        !location ||
        typeof location.lat !== "function" ||
        typeof location.lng !== "function"
      ) {
        throw new Error(
          "Google did not return coordinates for that address. Try another result.",
        );
      }

      selectedPlaceRef.current = {
        address: formattedAddress,

        lat: location.lat(),

        lng: location.lng(),
      };

      setAddress(formattedAddress);

      placesSessionRef.current = null;

      setMessage("Address selected. Confirm the details and add the stop.");
    } catch (error) {
      console.error("Could not select Google address:", error);

      setMessage(
        error instanceof Error
          ? error.message
          : "Could not load the selected address.",
      );
    } finally {
      setBusy(false);
    }
  };

  const stopScanner = useCallback(() => {
    hasScannedRef.current = true;

    controlsRef.current?.stop();

    controlsRef.current = null;
    cameraTrackRef.current = null;
    setCameraZoomRange(null);

    scannerStartingRef.current = false;

    setScannerOpen(false);
  }, []);

  useEffect(() => {
    return () => {
      hasScannedRef.current = true;

      controlsRef.current?.stop();

      controlsRef.current = null;

      scannerStartingRef.current = false;
    };
  }, []);

  // PDF417 package scanner.

  const scanBarcode = async () => {
    if (scannerStartingRef.current || scannerOpen) return;

    scannerStartingRef.current = true;

    hasScannedRef.current = false;

    setMessage("");

    setScannerOpen(true);

    try {
      const { BrowserMultiFormatReader } = await import("@zxing/browser");

      const hints = new Map<DecodeHintType, unknown>();

      hints.set(DecodeHintType.POSSIBLE_FORMATS, [BarcodeFormat.PDF_417]);
      hints.set(DecodeHintType.TRY_HARDER, true);

      const reader = new BrowserMultiFormatReader(hints, {
        delayBetweenScanAttempts: 60,
      });

      readerRef.current = reader;

      let video = videoRef.current;

      for (let attempt = 0; !video && attempt < 20; attempt++) {
        await new Promise((resolve) => setTimeout(resolve, 50));

        video = videoRef.current;
      }

      if (!video) {
        throw new Error("Camera preview could not be initialized.");
      }

      if (hasScannedRef.current) return;

      const onDecode = (result: any) => {
        if (!result || hasScannedRef.current) return;

        hasScannedRef.current = true;

        const raw = result.getText();

        const format = String(result.getBarcodeFormat());

        const parsed = parseFedExPayload(raw);

        if (typeof navigator !== "undefined" && "vibrate" in navigator) {
          navigator.vibrate(80);
        }

        setBarcode(raw);

        if (parsed) {
          if (parsed.address) {
            setAddress(parsed.address);

            selectedPlaceRef.current = null;
          }

          if (parsed.name) setName(parsed.name);

          const extraDetails = [
            parsed.postalCode && `Postal code: ${parsed.postalCode}`,

            parsed.weight && `Weight: ${parsed.weight}`,

            parsed.references.length > 0 &&
              `References: ${parsed.references.join(", ")}`,
          ]

            .filter(Boolean)

            .join(" · ");

          setMessage(
            `${format} barcode decoded. ${
              parsed.address
                ? "Address extracted. Confirm it before adding the stop."
                : "Package details found, but enter the delivery address manually."
            }${extraDetails ? ` ${extraDetails}` : ""}`,
          );
        } else {
          setMessage(
            `${format} barcode decoded, but the FedEx address format was not recognized. Enter the delivery address manually.`,
          );
        }

        controlsRef.current?.stop();

        controlsRef.current = null;

        scannerStartingRef.current = false;

        setScannerOpen(false);
      };

      try {
        controlsRef.current = await reader.decodeFromConstraints(
          {
            audio: false,

            video: {
              facingMode: { ideal: "environment" },

              width: { ideal: 1920 },

              height: { ideal: 1080 },
            },
          },

          video,

          onDecode,
        );
        if (!hasScannedRef.current) void configureCamera(video);
      } catch (primaryError) {
        if (hasScannedRef.current) return;

        const devices = await BrowserMultiFormatReader.listVideoInputDevices();

        if (!devices.length) throw primaryError;

        const preferred = devices.find((device) =>
          /back|rear|environment/i.test(device.label),
        );

        const fallbackDevice = preferred ?? devices[devices.length - 1];

        controlsRef.current = await reader.decodeFromConstraints(
          {
            audio: false,

            video: {
              deviceId: {
                exact: fallbackDevice.deviceId,
              },

              width: { ideal: 1920 },

              height: { ideal: 1080 },
            },
          },

          video,

          onDecode,
        );
        if (!hasScannedRef.current) void configureCamera(video);
      }
    } catch (error) {
      controlsRef.current?.stop();

      controlsRef.current = null;

      scannerStartingRef.current = false;

      setScannerOpen(false);

      setMessage(
        error instanceof Error
          ? `Camera error: ${error.message}`
          : "Could not start the camera. Check camera permissions and try again.",
      );
    }
  };

  const addStop = async (e: React.FormEvent) => {
    e.preventDefault();
    const parsed = parseFedExPayload(barcode);
    const destination = address.trim() || parsed?.address || "";
    const normalizedBarcode = barcode.trim();

    if (!destination) {
      setMessage("Enter a delivery address before adding the package.");
      return;
    }

    const allExistingStops = [...stops, ...completed];
    if (
      normalizedBarcode &&
      allExistingStops.some((stop) =>
        packagesForStop(stop).some(
          (item) => item.barcode.trim() === normalizedBarcode,
        ),
      )
    ) {
      setMessage("That barcode is already saved in RoutePin.");
      return;
    }

    setBusy(true);
    setMessage("Checking Google address suggestions…");
    try {
      let resolvedAddress = destination;
      let lat: number | null = null;
      let lng: number | null = null;
      let usedGoogle = false;
      const selected = selectedPlaceRef.current;

      if (selected && selected.address === destination) {
        resolvedAddress = selected.address;
        lat = selected.lat;
        lng = selected.lng;
        usedGoogle = true;
      } else {
        const googleResult = await resolveWithGooglePlaces(destination);
        if (googleResult) {
          resolvedAddress = googleResult.address;
          lat = googleResult.lat;
          lng = googleResult.lng;
          usedGoogle = true;
        }
      }

      if (lat === null || lng === null) {
        setMessage(
          "No reliable Google match found. Trying the address fallback…",
        );
        const response = await fetch(
          `https://nominatim.openstreetmap.org/search?format=jsonv2&limit=1&q=${encodeURIComponent(destination)}`,
          {
            headers: { "Accept-Language": "en-CA,en" },
          },
        );
        if (!response.ok)
          throw new Error(
            "Address lookup failed. Please check the address and try again.",
          );
        const results = await response.json();
        if (!results.length)
          throw new Error(
            "Google found no reliable match and the fallback geocoder could not locate the address. The package was not added; check the address and try again.",
          );
        lat = Number(results[0].lat);
        lng = Number(results[0].lon);
        // Preserve the original scanned address if Google has no reliable match.
        resolvedAddress = destination;
      }

      if (!Number.isFinite(lat) || !Number.isFinite(lng))
        throw new Error("The address did not return valid map coordinates.");

      const packageItem: PackageItem = {
        id: crypto.randomUUID(),
        barcode: normalizedBarcode,
        description: description.trim(),
        brand,
        tapeColor,
        size: packageSize,
        truckLocation,
        deadline,
      };
      const stopName = name.trim() || parsed?.name || "";
      const activeMatch = stops.find((stop) =>
        sameDeliveryAddress(stop.address, resolvedAddress),
      );

      if (activeMatch) {
        const nextPackages = [...packagesForStop(activeMatch), packageItem];
        setStops((current) =>
          current.map((stop) =>
            stop.id === activeMatch.id
              ? {
                  ...stop,
                  address: resolvedAddress,
                  lat: lat as number,
                  lng: lng as number,
                  name: stop.name || stopName,
                  packages: nextPackages,
                  barcode: stop.barcode || normalizedBarcode,
                  description: stop.description || packageItem.description,
                  deliveryType: stop.deliveryType,
                }
              : stop,
          ),
        );
        setMessage(
          `Package added to the existing stop. This address now has ${nextPackages.length} package${nextPackages.length === 1 ? "" : "s"}.${usedGoogle ? " Google address confirmed." : " Address kept as scanned; fallback coordinates used."}`,
        );
      } else {
        const completedMatch = completed.find((stop) =>
          sameDeliveryAddress(stop.address, resolvedAddress),
        );
        if (completedMatch) {
          const nextPackages = [
            ...packagesForStop(completedMatch),
            packageItem,
          ];
          const reopenedStop: Stop = {
            ...completedMatch,
            name: completedMatch.name || stopName,
            address: resolvedAddress,
            lat: lat as number,
            lng: lng as number,
            packages: nextPackages,
            barcode: completedMatch.barcode || normalizedBarcode,
            description: completedMatch.description || packageItem.description,
            deliveryType: completedMatch.deliveryType,
          };
          setCompleted((current) =>
            current.filter((stop) => stop.id !== completedMatch.id),
          );
          setStops((current) => [...current, reopenedStop]);
          setMessage(
            `This address was completed earlier, so it has been returned to active stops with ${nextPackages.length} package${nextPackages.length === 1 ? "" : "s"}.`,
          );
        } else {
          const stop: Stop = {
            id: crypto.randomUUID(),
            name: stopName,
            address: resolvedAddress,
            barcode: normalizedBarcode,
            description: packageItem.description,
            packages: [packageItem],
            deliveryType: "Unknown",
            lat: lat as number,
            lng: lng as number,
            createdAt: Date.now(),
          };
          setStops((current) => [...current, stop]);
          setMessage(
            `New delivery stop added with 1 package.${usedGoogle ? " Google address confirmed." : " Address kept as scanned; fallback coordinates used."}`,
          );
        }
      }

      setAddress("");
      setBarcode("");
      setName("");
      setDescription("");
      setBrand("");
      setTapeColor("");
      setPackageSize("");
      setTruckLocation("");
      setDeadline("");

      selectedPlaceRef.current = null;
      placesSessionRef.current = null;
      setSuggestions([]);
      setSuggestionsOpen(false);
    } catch (error) {
      setMessage(
        error instanceof Error ? error.message : "Could not add this package.",
      );
    } finally {
      setBusy(false);
    }
  };

  const completeStop = (id: string) => {
    const stop = stops.find((item) => item.id === id);

    if (!stop) return;

    setStops((current) => current.filter((item) => item.id !== id));

    setCompleted((current) => [stop, ...current]);

    setMessage("Delivery marked complete.");
  };

  const undoStop = (id: string) => {
    const stop = completed.find((item) => item.id === id);

    if (!stop) return;

    setCompleted((current) => current.filter((item) => item.id !== id));

    setStops((current) => [...current, stop]);

    setMessage("Delivery moved back to active stops.");
  };

  const deleteStop = (id: string, isCompleted = false) => {
    const list = isCompleted ? completed : stops;

    const stop = list.find((item) => item.id === id);

    if (!stop) return;

    if (!confirm(`Delete "${stop.name || stop.address}" from your tracker?`)) {
      return;
    }

    if (isCompleted) {
      setCompleted((current) => current.filter((item) => item.id !== id));
    } else {
      setStops((current) => current.filter((item) => item.id !== id));
    }

    setMessage("Stop deleted.");
  };

  const optimizeRoute = async () => {
    if (!stops.length) {
      setMessage("Add at least one stop before optimizing your route.");
      return;
    }

    if (!navigator.geolocation) {
      setMessage("Your browser does not support location services.");
      return;
    }

    setOptimizing(true);
    setMessage("Getting your current location and checking package deadlines…");

    try {
      const position = await new Promise<GeolocationPosition>(
        (resolve, reject) => {
          navigator.geolocation.getCurrentPosition(resolve, reject, {
            enableHighAccuracy: true,
            timeout: 15000,
            maximumAge: 30000,
          });
        },
      );

      const currentLocation = {
        lat: position.coords.latitude,
        lng: position.coords.longitude,
      };
      // Fixed return destination: FedEx station, 985 Moodie Drive, Nepean, ON.
      const station = { lat: 45.2791694, lng: -75.8085255 };
      const coordinates = [
        `${currentLocation.lng},${currentLocation.lat}`,
        ...stops.map((stop) => `${stop.lng},${stop.lat}`),
        `${station.lng},${station.lat}`,
      ].join(";");

      setMessage("Calculating driving times and deadline-aware stop order…");
      const response = await fetch(
        `https://router.project-osrm.org/table/v1/driving/${coordinates}?annotations=duration`,
      );
      if (!response.ok) {
        throw new Error("The route service is temporarily unavailable.");
      }
      const result = await response.json();
      const durations: (number | null)[][] | undefined = result.durations;
      if (
        result.code !== "Ok" ||
        !Array.isArray(durations) ||
        durations.length !== stops.length + 2
      ) {
        throw new Error(
          "Could not calculate driving times for every stop. Check the map pins and try again.",
        );
      }

      const remaining = stops.map((stop, index) => ({
        stop,
        matrixIndex: index + 1,
        deadline: earliestStopDeadline(stop),
      }));
      const ordered: Stop[] = [];
      let currentMatrixIndex = 0;
      let elapsedSeconds = 0;
      const optimizationStart = Date.now();
      let missedDeadlines = 0;

      while (remaining.length) {
        const deadlineStops = remaining.filter((entry) => entry.deadline);
        let selectedIndex = 0;

        if (deadlineStops.length) {
          // Among deadline stops, choose the least remaining time (deadline slack),
          // using actual road travel duration from the current route position.
          let bestSlack = Number.POSITIVE_INFINITY;
          let bestTravel = Number.POSITIVE_INFINITY;
          for (let i = 0; i < remaining.length; i++) {
            const candidate = remaining[i];
            if (!candidate.deadline) continue;
            const travel =
              durations[currentMatrixIndex]?.[candidate.matrixIndex];
            if (travel == null || !Number.isFinite(travel)) continue;
            const arrival =
              optimizationStart + (elapsedSeconds + travel) * 1000;
            const slack = deadlineTimestamp(candidate.deadline) - arrival;
            if (
              slack < bestSlack ||
              (slack === bestSlack && travel < bestTravel)
            ) {
              bestSlack = slack;
              bestTravel = travel;
              selectedIndex = i;
            }
          }
          if (!remaining[selectedIndex].deadline) {
            throw new Error(
              "The route service could not connect to a stop with a delivery deadline.",
            );
          }
          if (bestSlack < 0) missedDeadlines++;
        } else {
          // Once all time-sensitive deliveries are placed, take the nearest next stop.
          let shortest = Number.POSITIVE_INFINITY;
          for (let i = 0; i < remaining.length; i++) {
            const travel =
              durations[currentMatrixIndex]?.[remaining[i].matrixIndex];
            if (travel != null && travel < shortest) {
              shortest = travel;
              selectedIndex = i;
            }
          }
        }

        const [selected] = remaining.splice(selectedIndex, 1);
        const travel = durations[currentMatrixIndex]?.[selected.matrixIndex];
        if (travel == null || !Number.isFinite(travel)) {
          throw new Error(
            "A stop is unreachable by the route service. Check its address pin.",
          );
        }
        elapsedSeconds += travel;
        ordered.push(selected.stop);
        currentMatrixIndex = selected.matrixIndex;
      }

      const returnSeconds = durations[currentMatrixIndex]?.[stops.length + 1];
      if (returnSeconds == null || !Number.isFinite(returnSeconds)) {
        throw new Error(
          "Could not calculate the return trip to 985 Moodie Drive.",
        );
      }
      elapsedSeconds += returnSeconds;

      setStops(ordered);
      const estimatedMinutes = Math.round(elapsedSeconds / 60);
      setMessage(
        `Route ordered from your current location to 985 Moodie Drive. ${estimatedMinutes} min estimated driving time, excluding delivery time and live traffic.${missedDeadlines ? ` ${missedDeadlines} deadline${missedDeadlines === 1 ? " was" : "s were"} already projected late using current time.` : " Package deadlines were included in the stop order."}`,
      );
    } catch (error) {
      let detail =
        error instanceof Error ? error.message : "Could not optimize route.";
      if (typeof error === "object" && error !== null && "code" in error) {
        const geoError = error as GeolocationPositionError;
        if (geoError.code === geoError.PERMISSION_DENIED) {
          detail =
            "Location permission was denied. Allow location access and try again.";
        } else if (
          geoError.code === geoError.POSITION_UNAVAILABLE ||
          geoError.code === geoError.TIMEOUT
        ) {
          detail =
            "Could not get your current location. Check GPS/location settings and try again.";
        }
      }
      setMessage(detail);
    } finally {
      setOptimizing(false);
    }
  };

  const clearDay = () => {
    if (
      !confirm(
        "Clear all active and completed stops from this device? This cannot be undone.",
      )
    ) {
      return;
    }

    setStops([]);

    setCompleted([]);

    setMessage("Route cleared.");
  };

  const progress = useMemo(
    () =>
      stops.length + completed.length
        ? Math.round(
            (completed.length / (stops.length + completed.length)) * 100,
          )
        : 0,

    [stops.length, completed.length],
  );

  const totalPackages = useMemo(
    () =>
      [...stops, ...completed].reduce(
        (total, stop) => total + packagesForStop(stop).length,
        0,
      ),
    [stops, completed],
  );

  const clearPackageFields = () => {
    setBarcode("");
    setAddress("");
    setName("");
    setDescription("");
    setBrand("");
    setTapeColor("");
    setPackageSize("");
    setTruckLocation("");
    setDeadline("");

    setSuggestions([]);
    setSuggestionsOpen(false);
    selectedPlaceRef.current = null;
    placesSessionRef.current = null;
    setMessage("");
  };

  const updateAddress = (value: string) => {
    setAddress(value);

    selectedPlaceRef.current = null;

    setSuggestionsOpen(true);
  };

  const searchTerm = stopSearch.trim().toLowerCase();
  const matchesStopSearch = (stop: Stop) =>
    !searchTerm ||
    [
      stop.name,
      stop.address,
      stop.barcode,
      stop.description,
      ...packagesForStop(stop).flatMap((item) => [
        item.barcode,
        item.description,
        packageSummary(item),
        item.deadline ?? "",
      ]),
    ].some((value) => (value ?? "").toLowerCase().includes(searchTerm));
  const visibleStops = stops.filter(matchesStopSearch);
  const visibleCompleted = completed.filter(matchesStopSearch);

  return (
    <main className="app-shell">
      <style jsx>{`
        .stats-grid {
          grid-template-columns: repeat(4, minmax(0, 1fr));
        }

        @media (max-width: 900px) {
          .stats-grid {
            grid-template-columns: repeat(2, minmax(0, 1fr));
          }
        }

        .camera-box {
          margin-top: 14px;

          overflow: hidden;

          border: 1px solid #dce4eb;

          border-radius: 14px;

          background: #101820;
        }

        .camera-preview {
          position: relative;

          width: 100%;

          aspect-ratio: 4 / 3;

          overflow: hidden;

          background: #101820;
        }

        .camera-preview video {
          display: block;

          width: 100%;

          height: 100%;

          object-fit: cover;
        }

        .scan-overlay {
          position: absolute;

          inset: 0;

          display: flex;

          align-items: center;

          justify-content: center;

          pointer-events: none;

          background: rgba(0, 0, 0, 0.15);
        }

        .scan-frame {
          position: relative;

          width: 90%;

          height: 44%;

          border: 1px dashed rgba(255, 255, 255, 0.8);

          border-radius: 8px;
        }

        .corner {
          position: absolute;

          width: 24px;

          height: 24px;

          border-color: #32d583;

          border-style: solid;
        }

        .top-left {
          top: -2px;

          left: -2px;

          border-width: 4px 0 0 4px;

          border-radius: 7px 0 0 0;
        }

        .top-right {
          top: -2px;

          right: -2px;

          border-width: 4px 4px 0 0;

          border-radius: 0 7px 0 0;
        }

        .bottom-left {
          bottom: -2px;

          left: -2px;

          border-width: 0 0 4px 4px;

          border-radius: 0 0 0 7px;
        }

        .bottom-right {
          right: -2px;

          bottom: -2px;

          border-width: 0 4px 4px 0;

          border-radius: 0 0 7px 0;
        }

        .scan-line {
          position: absolute;

          top: 50%;

          left: 4%;

          width: 92%;

          height: 2px;

          background: #32d583;

          box-shadow: 0 0 8px rgba(50, 213, 131, 0.8);
        }

        .scan-instructions {
          margin: 0;

          padding: 12px;

          color: #fff;

          font-size: 13px;

          line-height: 1.5;

          text-align: center;
        }

        .clear-fields-button {
          display: flex;
          width: 100%;
          align-items: center;
          justify-content: center;
          gap: 8px;
          margin-top: 10px;
          padding: 12px 16px;
          border: 1px solid #d0d5dd;
          border-radius: 12px;
          background: transparent;
          color: #344054;
          font: inherit;
          font-weight: 600;
          cursor: pointer;
          transition:
            background 0.15s ease,
            border-color 0.15s ease;
        }

        .clear-fields-button:hover:not(:disabled) {
          border-color: #98a2b3;
          background: #f9fafb;
        }

        .clear-fields-button:disabled {
          cursor: not-allowed;
          opacity: 0.55;
        }

        .address-field {
          position: relative;
        }

        .address-suggestions {
          position: absolute;

          z-index: 1000;

          top: calc(100% - 2px);

          right: 0;

          left: 0;

          overflow: hidden;

          border: 1px solid #dce4eb;

          border-radius: 0 0 12px 12px;

          background: #fff;

          box-shadow: 0 10px 25px rgba(16, 24, 40, 0.12);
        }

        .suggestion-button {
          display: block;

          width: 100%;

          padding: 12px 14px;

          border: 0;

          border-bottom: 1px solid #edf0f3;

          background: #fff;

          color: #202c39;

          font: inherit;

          text-align: left;

          cursor: pointer;
        }

        .suggestion-button:hover,
        .suggestion-button:focus {
          background: #f0f7ff;

          outline: none;
        }

        .suggestion-button:last-child {
          border-bottom: 0;
        }

        .suggestion-main {
          display: block;

          font-size: 13px;

          font-weight: 600;

          line-height: 1.45;
        }

        .suggestion-caption {
          display: block;

          margin-top: 6px;

          padding: 7px 10px;

          background: #f8fafc;

          color: #64748b;

          font-size: 10px;

          text-align: right;
        }

        .optimize-button {
          display: flex;

          width: 100%;

          align-items: center;

          justify-content: center;

          gap: 9px;

          margin: 0 0 14px;

          padding: 12px 14px;

          border: 1px solid #b9d7fa;

          border-radius: 12px;

          background: #eff6ff;

          color: #174b87;

          font: inherit;

          font-size: 13px;

          font-weight: 700;

          cursor: pointer;
        }

        .optimize-button:disabled {
          opacity: 0.55;

          cursor: wait;
        }

        .stop-description {
          display: block;

          margin-top: 7px;

          color: #a65d00;

          font-size: 13px;

          font-weight: 700;

          line-height: 1.45;

          overflow-wrap: anywhere;
        }

        .package-fields-grid {
          display: grid;
          grid-template-columns: repeat(2, minmax(0, 1fr));
          gap: 10px;
        }

        .package-fields-grid label {
          min-width: 0;
        }

        .package-fields-grid select,
        .package-fields-grid input {
          width: 100%;
          min-width: 0;
        }

        .brand-option-dot,
        .package-brand-dot {
          display: inline-block;
          width: 9px;
          height: 9px;
          margin-right: 7px;
          border-radius: 50%;
          vertical-align: middle;
        }

        .package-brand-dot {
          flex: 0 0 9px;
          margin: 4px 0 0;
        }

        .package-deadline {
          display: inline-flex;
          margin-top: 5px;
          padding: 2px 7px;
          border-radius: 6px;
          background: #fff4e5;
          color: #9a4d00;
          font-size: 11px;
          font-weight: 700;
        }

        .stop-deadline {
          display: inline-flex;
          margin: 7px 0 0 6px;
          padding: 3px 8px;
          border-radius: 999px;
          background: #fff1db;
          color: #9a4d00;
          font-size: 11px;
          font-weight: 700;
        }

        .package-list {
          display: grid;
          gap: 6px;
          margin-top: 10px;
        }

        .package-row {
          display: flex;
          align-items: flex-start;
          gap: 8px;
          padding: 8px 10px;
          border: 1px solid #e5eaf0;
          border-radius: 9px;
          background: #f8fafc;
          color: #334155;
          font-size: 12px;
          line-height: 1.45;
          overflow-wrap: anywhere;
        }

        .package-row strong {
          display: block;
          color: #1f2937;
          font-size: 12px;
        }

        .package-count {
          display: inline-flex;
          align-items: center;
          margin-top: 7px;
          padding: 3px 8px;
          border-radius: 999px;
          background: #eaf3ff;
          color: #174b87;
          font-size: 11px;
          font-weight: 700;
        }

        .stop-actions {
          display: flex;

          align-items: center;

          gap: 7px;

          flex-shrink: 0;
        }

        .delete-button {
          display: inline-flex;

          width: 34px;

          height: 34px;

          align-items: center;

          justify-content: center;

          border: 1px solid #f1c9c9;

          border-radius: 9px;

          background: #fff;

          color: #b42318;

          font-size: 18px;

          cursor: pointer;
        }

        .delete-button:hover {
          background: #fff1f0;
        }

        .completed-item .stop-actions {
          margin-left: auto;
        }

        @media (max-width: 600px) {
          .package-fields-grid {
            grid-template-columns: 1fr 1fr;
          }

          .stop-item {
            flex-wrap: wrap;
          }

          .stop-details {
            min-width: 0;

            flex: 1;
          }

          .stop-actions {
            width: 100%;

            justify-content: flex-end;
          }

          .scan-frame {
            width: 92%;

            height: 40%;
          }

          .corner {
            width: 20px;

            height: 20px;
          }
        }
      `}</style>

      <header className="topbar">
        <a className="brand" href="#">
          <span className="brand-mark">R</span>

          <span>
            route<span className="brand-accent">pin</span>
            <small>DELIVERY STOP TRACKER</small>
          </span>
        </a>

        <div className="topbar-right">
          <span className="privacy-dot" /> Saved on this device{" "}
          <button
            className="icon-button"
            title="Clear route"
            onClick={clearDay}
          >
            ↺
          </button>
        </div>
      </header>

      <section className="welcome">
        <div>
          <div className="eyebrow">YOUR ROUTE, AT A GLANCE</div>

          <h1>
            Make every stop <span>count.</span>
          </h1>

          <p>Scan a package, pin the address, and keep your day moving.</p>
        </div>

        <div className="date-chip">● &nbsp; LIVE ROUTE</div>
      </section>

      <section className="stats-grid">
        <div className="stat-card package-stat">
          <div className="stat-label">TOTAL PACKAGES</div>
          <div className="stat-number">
            {totalPackages.toString().padStart(2, "0")}
          </div>
          <div className="stat-foot">Packages scanned today</div>
        </div>

        <div className="stat-card active-stat">
          <div className="stat-label">
            REMAINING STOPS <span>↗</span>
          </div>

          <div className="stat-number">
            {stops.length.toString().padStart(2, "0")}
          </div>

          <div className="stat-foot">Deliveries left to complete</div>
        </div>

        <div className="stat-card">
          <div className="stat-label">COMPLETED</div>

          <div className="stat-number">
            {completed.length.toString().padStart(2, "0")}
          </div>

          <div className="stat-foot">Stops finished today</div>
        </div>

        <div className="stat-card progress-card">
          <div className="stat-label">ROUTE PROGRESS</div>

          <div className="progress-row">
            <div className="stat-number">
              {progress}

              <small>%</small>
            </div>

            <div
              className="progress-ring"
              style={{
                background: `conic-gradient(#f5a623 ${progress * 3.6}deg, #e8edf1 0deg)`,
              }}
            >
              <div />
            </div>
          </div>

          <div className="progress-track">
            <span style={{ width: `${progress}%` }} />
          </div>

          <div className="stat-foot">Keep up the good work</div>
        </div>
      </section>

      <section className="workspace">
        <div className="map-panel">
          <div className="panel-heading">
            <div>
              <h2>Stop map</h2>

              <p>
                {stops.length
                  ? `${stops.length} active ${stops.length === 1 ? "stop" : "stops"} on your route`
                  : "Your scanned stops will appear here"}
              </p>
            </div>

            <span className="map-legend">
              <i /> Active stop
            </span>
          </div>

          <div className="map-wrap">
            <MapView stops={stops} onComplete={completeStop} />

            {!stops.length && (
              <div className="map-empty">
                <div className="empty-icon">⌖</div>

                <strong>Your route starts here</strong>

                <span>Add your first package to see it on the map.</span>
              </div>
            )}
          </div>

          <div className="map-footer">
            <span>Map data © OpenStreetMap contributors</span>

            <span>Tap a pin for directions</span>
          </div>
        </div>

        <aside className="side-panel">
          <div className="panel-heading side-heading">
            <div>
              <h2>Add a package</h2>

              <p>Scan each package; same-address packages are grouped</p>
            </div>

            <span className="step-badge">01</span>
          </div>

          <button
            type="button"
            className={`scan-button ${scannerOpen ? "scanning" : ""}`}
            onClick={scannerOpen ? stopScanner : scanBarcode}
          >
            <span className="scan-icon">▦</span>

            <span>
              <strong>
                {scannerOpen ? "Stop scanning" : "Scan package barcode"}
              </strong>

              <small>
                {scannerOpen ? "Camera is active" : "Use your phone camera"}
              </small>
            </span>

            <span className="button-arrow">{scannerOpen ? "×" : "↗"}</span>
          </button>

          {scannerOpen && (
            <div className="camera-box">
              <div className="camera-preview">
                <video ref={videoRef} autoPlay muted playsInline />

                <div className="scan-overlay" aria-hidden="true">
                  <div className="scan-frame">
                    <span className="corner top-left" />

                    <span className="corner top-right" />

                    <span className="corner bottom-left" />

                    <span className="corner bottom-right" />

                    <span className="scan-line" />
                  </div>
                </div>
              </div>

              {cameraZoomRange && (
                <div className="camera-zoom-controls">
                  <label htmlFor="routepin-camera-zoom">
                    Camera zoom: {cameraZoom.toFixed(1)}×
                  </label>
                  <input
                    id="routepin-camera-zoom"
                    type="range"
                    min={cameraZoomRange.min}
                    max={cameraZoomRange.max}
                    step={cameraZoomRange.step}
                    value={cameraZoom}
                    onChange={(event) =>
                      void changeCameraZoom(Number(event.target.value))
                    }
                  />
                </div>
              )}

              <p className="scan-instructions">
                Align the entire PDF417 barcode inside the frame. Keep your
                phone steady, avoid glare, and make sure the bars are sharp.
              </p>
            </div>
          )}

          <div className="or-divider">
            <span />
            OR ENTER MANUALLY
            <span />
          </div>

          <form className="stop-form" onSubmit={addStop}>
            <label>
              BARCODE / TRACKING NUMBER <span>OPTIONAL</span>
              <input
                value={barcode}
                onChange={(e) => {
                  const value = e.target.value;

                  setBarcode(value);

                  const parsed = parseFedExPayload(value);

                  if (parsed) {
                    if (parsed.address) {
                      setAddress(parsed.address);

                      selectedPlaceRef.current = null;
                    }

                    if (parsed.name) setName(parsed.name);

                    setMessage(
                      parsed.address
                        ? "FedEx address details detected. Confirm the address before adding the stop."
                        : "FedEx package details detected. Enter the delivery address manually.",
                    );
                  }
                }}
                placeholder="Scan or paste barcode data"
              />
            </label>

            <label>
              RECIPIENT / STOP NAME <span>OPTIONAL</span>
              <input
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="e.g. Smith residence"
              />
            </label>

            <div className="package-fields-grid">
              <label>
                STORE / PACKAGE TYPE <span>OPTIONAL</span>
                <select
                  value={brand}
                  onChange={(e) => setBrand(e.target.value)}
                >
                  <option value="">Select type</option>
                  <option value="Walmart">🔵 Walmart</option>
                  <option value="Hello Fresh">🟢 Hello Fresh</option>
                  <option value="Pet Valu">🟣 Pet Valu</option>
                  <option value="Treatsmart">🔴 Treatsmart</option>
                  <option value="Tires">⚫ Tires</option>
                </select>
              </label>

              <label>
                TAPE COLOR <span>OPTIONAL</span>
                <select
                  value={tapeColor}
                  onChange={(e) => setTapeColor(e.target.value)}
                >
                  <option value="">No tape / N/A</option>
                  <option value="Yellow">Yellow tape</option>
                  <option value="Green">Green tape</option>
                  <option value="Blue">Blue tape</option>
                  <option value="Red">Red tape</option>
                </select>
              </label>

              <label>
                PACKAGE SIZE <span>OPTIONAL</span>
                <select
                  value={packageSize}
                  onChange={(e) => setPackageSize(e.target.value)}
                >
                  <option value="">Select size</option>
                  <option value="Small">Small</option>
                  <option value="Medium">Medium</option>
                  <option value="Large">Large</option>
                </select>
              </label>

              <label>
                TRUCK LOCATION <span>OPTIONAL</span>
                <select
                  value={truckLocation}
                  onChange={(e) => setTruckLocation(e.target.value)}
                >
                  <option value="">Select location</option>
                  <option value="Floor">Floor</option>
                  {Array.from(
                    { length: 16 },
                    (_, index) => 1000 + index * 500,
                  ).map((shelf) => (
                    <option key={shelf} value={`Shelf ${shelf}`}>
                      Shelf {shelf}
                    </option>
                  ))}
                </select>
              </label>

              <label>
                DELIVERY DEADLINE <span>OPTIONAL</span>
                <input
                  type="time"
                  value={deadline}
                  onChange={(e) => setDeadline(e.target.value)}
                  aria-label="Package delivery deadline"
                />
              </label>

              <label>
                EXTRA DETAILS <span>OPTIONAL</span>
                <input
                  value={description}
                  onChange={(e) => setDescription(e.target.value)}
                  placeholder="e.g. Long / heavy / brown box"
                />
              </label>
            </div>

            <label className="address-field">
              DELIVERY ADDRESS <b>*</b>
              <textarea
                required
                value={address}
                onChange={(e) => updateAddress(e.target.value)}
                onFocus={() => setSuggestionsOpen(true)}
                onBlur={() => {
                  window.setTimeout(() => setSuggestionsOpen(false), 180);
                }}
                placeholder="Start typing a street address…"
                rows={3}
                autoComplete="off"
              />
              {suggestionsOpen && suggestions.length > 0 && (
                <div
                  className="address-suggestions"
                  role="listbox"
                  aria-label="Address suggestions"
                >
                  {suggestions.map((suggestion) => (
                    <button
                      key={suggestion.id}
                      type="button"
                      className="suggestion-button"
                      role="option"
                      aria-selected={false}
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={() => void selectSuggestion(suggestion)}
                    >
                      <span className="suggestion-main">
                        {suggestion.label}
                      </span>
                    </button>
                  ))}

                  <div className="suggestion-caption">
                    Google Maps address suggestions
                  </div>
                </div>
              )}
            </label>

            <button className="add-button" disabled={busy}>
              {busy ? (
                <>
                  <span className="spinner" /> Working…
                </>
              ) : (
                <>
                  <span>＋</span> Add package to route{" "}
                  <span className="button-arrow">↗</span>
                </>
              )}
            </button>

            <button
              type="button"
              className="clear-fields-button"
              onClick={clearPackageFields}
              disabled={busy}
            >
              <span aria-hidden="true">↺</span> Clear package fields
            </button>
          </form>

          {message && (
            <div
              className={`message ${
                /failed|could not|not found|already|no camera|camera error|denied|error/i.test(
                  message,
                )
                  ? "message-error"
                  : ""
              }`}
              role="status"
            >
              {message}
            </div>
          )}

          <div className="privacy-note">
            <span>ⓘ</span>

            <p>
              PDF417 barcodes are decoded in your browser. Confirm the address
              and package description before adding a stop.
            </p>
          </div>
        </aside>
      </section>

      <section className="stops-section">
        <div className="section-heading">
          <div>
            <div className="eyebrow">YOUR DELIVERY LIST</div>

            <h2>
              Stops to make <span className="count-pill">{stops.length}</span>
            </h2>
          </div>

          <button
            className="text-button"
            onClick={() => setShowCompleted((value) => !value)}
          >
            {showCompleted
              ? "Hide completed"
              : `View completed (${completed.length})`}{" "}
            <span>→</span>
          </button>
        </div>

        <div className="stop-search-wrap">
          <input
            type="search"
            className="stop-search-input"
            placeholder="Search address, recipient, barcode or truck location"
            aria-label="Search saved delivery stops"
            value={stopSearch}
            onChange={(event) => setStopSearch(event.target.value)}
          />
          {stopSearch && (
            <button
              type="button"
              className="stop-search-clear"
              onClick={() => setStopSearch("")}
            >
              Clear
            </button>
          )}
        </div>
        {searchTerm && (
          <p className="stop-search-count">
            {visibleStops.length} active and {visibleCompleted.length} completed
            matches
          </p>
        )}

        <button
          type="button"
          className="optimize-button"
          disabled={optimizing || stops.length === 0}
          onClick={() => void optimizeRoute()}
        >
          <span>{optimizing ? "◌" : "⌖"}</span>

          {optimizing
            ? "Optimizing route…"
            : `Optimize from my location → 985 Moodie Drive (${stops.length} stops)`}
        </button>

        {visibleStops.length ? (
          <div className="stop-list">
            {visibleStops.map((stop, index) => (
              <article className="stop-item" key={stop.id}>
                <div className="stop-index">
                  {String(index + 1).padStart(2, "0")}
                </div>

                <div className="stop-details">
                  <div className="stop-title-row">
                    <strong>{stop.name || `Delivery stop ${index + 1}`}</strong>
                  </div>

                  <span>{stop.address}</span>

                  <span className="package-count">
                    {packagesForStop(stop).length} package
                    {packagesForStop(stop).length === 1 ? "" : "s"} at this
                    address
                  </span>
                  {earliestStopDeadline(stop) && (
                    <span className="stop-deadline">
                      Earliest deadline: {earliestStopDeadline(stop)}
                    </span>
                  )}
                  <div className="package-list">
                    {packagesForStop(stop).map((item, packageIndex) => (
                      <div className="package-row" key={item.id}>
                        {item.brand && BRAND_COLORS[item.brand] && (
                          <span
                            className="package-brand-dot"
                            style={{
                              backgroundColor: BRAND_COLORS[item.brand],
                            }}
                            aria-label={`${item.brand} package`}
                            title={item.brand}
                          />
                        )}
                        <div>
                          <strong>Package {packageIndex + 1}</strong>
                          {item.brand ? `${item.brand} · ` : ""}
                          {packageSummary(item) || "Package details not added"}
                          {item.deadline && (
                            <span className="package-deadline">
                              Deliver by {item.deadline}
                            </span>
                          )}
                        </div>
                      </div>
                    ))}
                  </div>
                </div>

                <div className="stop-actions">
                  <a
                    className="navigate-button"
                    href={googleMapsUrl(stop.address)}
                    target="_blank"
                    rel="noreferrer"
                  >
                    Navigate <span>↗</span>
                  </a>

                  <button
                    className="complete-button"
                    onClick={() => completeStop(stop.id)}
                    title="Mark this delivery complete"
                    aria-label={`Complete ${stop.name || stop.address}`}
                  >
                    ✓
                  </button>

                  <button
                    className="delete-button"
                    onClick={() => deleteStop(stop.id)}
                    title="Delete this stop"
                    aria-label={`Delete ${stop.name || stop.address}`}
                  >
                    ×
                  </button>
                </div>
              </article>
            ))}
          </div>
        ) : (
          <div className="list-empty">
            <span>✓</span>

            <div>
              <strong>All caught up</strong>

              <p>
                {searchTerm
                  ? "No active stops match your search."
                  : "No active stops. Scan a package or add an address to get started."}
              </p>
            </div>
          </div>
        )}

        {(showCompleted ||
          (searchTerm.length > 0 && visibleCompleted.length > 0)) && (
          <div className="completed-list">
            <div className="completed-title">COMPLETED DELIVERIES</div>

            {visibleCompleted.length ? (
              visibleCompleted.map((stop) => (
                <article className="stop-item completed-item" key={stop.id}>
                  <div className="stop-index done">✓</div>

                  <div className="stop-details">
                    <div className="stop-title-row">
                      <strong>{stop.name || "Delivery stop"}</strong>
                    </div>

                    <span>{stop.address}</span>

                    <span className="package-count">
                      {packagesForStop(stop).length} package
                      {packagesForStop(stop).length === 1 ? "" : "s"} at this
                      address
                    </span>
                    {earliestStopDeadline(stop) && (
                      <span className="stop-deadline">
                        Earliest deadline: {earliestStopDeadline(stop)}
                      </span>
                    )}
                    <div className="package-list">
                      {packagesForStop(stop).map((item, packageIndex) => (
                        <div className="package-row" key={item.id}>
                          {item.brand && BRAND_COLORS[item.brand] && (
                            <span
                              className="package-brand-dot"
                              style={{
                                backgroundColor: BRAND_COLORS[item.brand],
                              }}
                              aria-label={`${item.brand} package`}
                              title={item.brand}
                            />
                          )}
                          <div>
                            <strong>
                              Package {packageIndex + 1}
                              {item.brand ? ` · ${item.brand}` : ""}
                            </strong>
                            {packageSummary(item) ||
                              "Package details not added"}
                            {item.deadline && (
                              <span className="package-deadline">
                                Deliver by {item.deadline}
                              </span>
                            )}
                          </div>
                        </div>
                      ))}
                    </div>
                  </div>

                  <div className="stop-actions">
                    <button
                      className="undo-button"
                      onClick={() => undoStop(stop.id)}
                    >
                      Undo
                    </button>

                    <button
                      className="delete-button"
                      onClick={() => deleteStop(stop.id, true)}
                      title="Delete completed stop"
                      aria-label={`Delete ${stop.name || stop.address}`}
                    >
                      ×
                    </button>
                  </div>
                </article>
              ))
            ) : (
              <p className="no-completed">No completed deliveries yet.</p>
            )}
          </div>
        )}
      </section>

      <footer className="footer">
        <span>
          ROUTEPIN <b>•</b> BUILT FOR THE ROAD
        </span>

        <span>
          Packages and stops are stored locally on this device. Don&apos;t enter
          unnecessary customer information.
        </span>
      </footer>
    </main>
  );
}
