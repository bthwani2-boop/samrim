"use strict";

const fs = require("fs");
const path = require("path");
const { parseEnv } = require("node:util");

const repositoryRoot = path.resolve(__dirname, "../..");

const PERMISSION_TEXT = {
  locationWhenInUse: "نحتاج الوصول إلى موقعك عند طلب التقاط موقع العنوان أو أصل المتجر.",
  captainForeground: "يستخدم بثواني موقعك أثناء مهمة توصيل نشطة فقط لإتاحته لفريق العمليات.",
  captainBackground: "يستخدم بثواني موقعك أثناء مهمة التوصيل النشطة في الخلفية فقط بموافقتك مع إشعار دائم.",
};

// All three registered Android apps share one approved Firebase project.
const FIREBASE_PROJECT = Object.freeze({ id: "bthwani-platform", number: "663095381335" });

const MAP_KEY_NAMES = {
  "customer": { android: "GOOGLE_MAPS_ANDROID_API_KEY_CUSTOMER", ios: "GOOGLE_MAPS_IOS_API_KEY_CUSTOMER" },
  "app-captain": { android: "GOOGLE_MAPS_ANDROID_API_KEY_APP_CAPTAIN", ios: "GOOGLE_MAPS_IOS_API_KEY_APP_CAPTAIN" },
  "merchant": { android: "GOOGLE_MAPS_ANDROID_API_KEY_MERCHANT", ios: "GOOGLE_MAPS_IOS_API_KEY_MERCHANT" },
};

function mobileMapsApiKeys(appKey) {
  const names = MAP_KEY_NAMES[appKey];
  const resolveKey = (source, platform) => source[names[platform]]?.trim() || undefined;
  const android = resolveKey(process.env, "android");
  const ios = resolveKey(process.env, "ios");
  const secretsRoot = process.env.BTHWANI_SECRETS_ROOT?.trim();
  if ((android && ios) || !secretsRoot) return { android, ios };

  // Read the explicitly authorized source once for both platforms. Native
  // dotenv parsing does not populate process.env or import unrelated values.
  let file;
  try {
    file = parseEnv(fs.readFileSync(path.join(secretsRoot, "env", "mobile.env"), "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return { android, ios };
    throw new Error("Cannot read the explicitly configured mobile.env");
  }
  return {
    android: android || resolveKey(file, "android"),
    ios: ios || resolveKey(file, "ios"),
  };
}

function appRoot(appKey) {
  const surfaces = { "customer": "customer", "merchant": "merchant", "app-captain": "captain" };
  const folder = surfaces[appKey];
  if (!folder) throw new Error("UNKNOWN_EXPO_SURFACE " + appKey);
  return path.resolve(__dirname, "../..", "apps", folder);
}

function readMobileConfig(appKey) {
  const configPath = path.join(appRoot(appKey), "mobile.config.json");
  if (!fs.existsSync(configPath)) {
    throw new Error("Missing app-owned mobile config: " + configPath);
  }
  const app = JSON.parse(fs.readFileSync(configPath, "utf8"));
  if (typeof app.firebaseAndroidAppId !== "string" || !app.firebaseAndroidAppId.startsWith("1:" + FIREBASE_PROJECT.number + ":android:") || !/^1:[0-9]+:android:[0-9a-f]+$/.test(app.firebaseAndroidAppId)) {
    throw new Error("Invalid registered Firebase Android app identity for " + appKey);
  }
  return app;
}

function appAsset(appKey, fileName) {
  const absolute = path.join(appRoot(appKey), "assets", fileName);
  return fs.existsSync(absolute) ? "./assets/" + fileName : undefined;
}

function readDesignSystemSurfaceColors() {
  const cssPath = path.join(repositoryRoot, "packages", "design-system", "theme.css");
  const source = fs.readFileSync(cssPath, "utf8");
  const lightBlock = source.match(/^:root\s*\{([\s\S]*?)^\}/m)?.[1];
  const darkBlock = source.match(/@media \(prefers-color-scheme: dark\)\s*\{\s*:root\s*\{([\s\S]*?)^\s*\}\s*\}/m)?.[1];

  function readSurface(block, mode) {
    const value = block?.match(/^\s*--surface-warm:\s*([^;]+);$/m)?.[1]?.trim();
    if (!value) throw new Error("Missing --surface-warm in " + mode + " design-system theme projection");
    return value;
  }

  return { light: readSurface(lightBlock, "light"), dark: readSurface(darkBlock, "dark") };
}

const designSystemSurfaceColors = readDesignSystemSurfaceColors();

function buildPlugins(appKey, { cameraMode, locationMode, web }) {
  const plugins = [
    // SDK 58 Web route splitting stays enabled in production; use synchronous routes in dev.
    web
      ? ["expo-router", {
          asyncRoutes: { web: "production" },
          ...(appKey === "merchant" ? {
            redirects: ["/activate", "/setup"].map(source => ({
              source, destination: "/", methods: ["GET", "HEAD"],
            })),
          } : {}),
        }]
      : "expo-router",
    "expo-updates", "expo-system-ui",
    "expo-asset", "expo-font", "expo-image", "expo-status-bar", "expo-video",
  ];
  if (appKey === "customer" || appKey === "merchant") plugins.push("expo-sharing");
  if (appKey === "customer" || appKey === "app-captain") plugins.push("expo-web-browser");

  const splashIcon = appAsset(appKey, "splash-icon.png");
  plugins.push(
    splashIcon
      ? [
          "expo-splash-screen",
          {
            image: splashIcon,
            imageWidth: 220,
            resizeMode: "contain",
            backgroundColor: designSystemSurfaceColors.light,
            dark: { image: splashIcon, backgroundColor: designSystemSurfaceColors.dark },
          },
        ]
      : "expo-splash-screen",
  );

  if (locationMode === "foreground" || locationMode === "background") {
    const locationOptions = {
      locationWhenInUsePermission: locationMode === "background" ? PERMISSION_TEXT.captainForeground : PERMISSION_TEXT.locationWhenInUse,
      ...(locationMode === "background" ? {
        locationAlwaysAndWhenInUsePermission: PERMISSION_TEXT.captainBackground,
        isAndroidBackgroundLocationEnabled: true,
        isAndroidForegroundServiceEnabled: true,
        isIosBackgroundLocationEnabled: true,
      } : {}),
    };
    plugins.push(["expo-location", locationOptions]);
  }

  if (cameraMode === "barcode") {
    plugins.push(["expo-camera", {
      cameraPermission: "نحتاج الوصول إلى الكاميرا لمسح باركود المنتجات أو التقاط صورة أو فيديو عند اختيارك.",
      microphonePermission: undefined,
      recordAudioAndroid: false,
      barcodeScannerEnabled: true,
    }]);
  }

  if (["customer", "merchant", "app-captain"].includes(appKey)) {
    plugins.push(["expo-image-picker", {
      photosPermission: "نحتاج الوصول إلى الصور التي تختارها لمنتجاتك أو مرفقات طلباتك.",
      cameraPermission: "نحتاج الوصول إلى الكاميرا فقط عندما تختار التقاط صورة أو فيديو.",
      microphonePermission: "نحتاج الوصول إلى الميكروفون فقط عند تسجيل رسالة صوتية أو فيديو.",
    }]);
  }

  if (["customer", "merchant", "app-captain"].includes(appKey)) {
    plugins.push(["expo-audio", {
      microphonePermission: "نحتاج الوصول إلى الميكروفون فقط عند تسجيل رسالة صوتية.",
      recordAudioAndroid: true,
      enableBackgroundRecording: false,
      enableBackgroundPlayback: false,
    }]);
  }

  if (["customer", "merchant", "app-captain"].includes(appKey)) {
    plugins.push(["expo-notifications", {
      defaultChannel: "order-classic-v1",
      sounds: ["../../tools/mobile/assets/sounds/order_classic.wav", "../../tools/mobile/assets/sounds/order_soft.wav", "../../tools/mobile/assets/sounds/order_urgent.wav"],
    }]);
  }
  // Calendar is add-only on iOS: never request to read the user's schedule.
  plugins.push(["expo-calendar", {
    calendarPermission: "تسمح هذه الميزة بإضافة الموعد الذي تختاره إلى تقويمك.",
    writeOnlyCalendarPermission: "إضافة موعد تختاره إلى التقويم دون قراءة مواعيدك.",
    writeOnlyAccess: true,
  }]);
  if (appKey === "customer" || appKey === "merchant") {
    // Contact selection must be initiated by the user; never enumerate contacts.
    plugins.push(["expo-contacts", {
      contactsPermission: "اختيار رقم صديق أو موظف لمشاركته أو دعوته بناءً على طلبك فقط.",
    }]);
  }
  plugins.push("expo-secure-store");
  plugins.push([
    "expo-localization",
    {
      supportedLocales: { ios: ["ar"], android: ["ar"] },
      forcesRTL: true,
      allowDynamicLocaleChangesAndroid: false,
    },
  ]);

  return plugins;
}

/**
 * @param {string} appKey
 * @param {{ cameraMode?: "barcode", locationMode?: "foreground" | "background", maps?: boolean, web?: boolean }} options
 */
function defineBthwaniExpoApp(appKey, options = {}) {
  const app = readMobileConfig(appKey);
  const locationMode = options.locationMode;
  const cameraMode = options.cameraMode;
  if (locationMode !== undefined && locationMode !== "foreground" && locationMode !== "background") {
    throw new Error("Invalid locationMode for " + appKey + ": " + locationMode);
  }
  if (cameraMode !== undefined && cameraMode !== "barcode") {
    throw new Error("Invalid cameraMode for " + appKey + ": " + cameraMode);
  }
  const icon = appAsset(appKey, "icon.png");
  const adaptiveIcon = appAsset(appKey, "adaptive-icon.png");
  const { android: androidMapsApiKey, ios: iosMapsApiKey } = options.maps ? mobileMapsApiKeys(appKey) : {};
  // Enforce the approved platform key independently. Android builds must not require
  // an unrelated iOS credential, and no native platform may silently proceed without its key.
  const nativeBuildPlatform = process.env.EAS_BUILD === "true" ? process.env.EAS_BUILD_PLATFORM : undefined;
  const enforceBothPlatforms = process.env.BTHWANI_ENFORCE_NATIVE_KEYS === "1" ||
    (process.env.EAS_BUILD === "true" && nativeBuildPlatform !== "android" && nativeBuildPlatform !== "ios");
  const missingRequiredMapKey = (enforceBothPlatforms && (!androidMapsApiKey || !iosMapsApiKey)) ||
    (nativeBuildPlatform === "android" && !androidMapsApiKey) ||
    (nativeBuildPlatform === "ios" && !iosMapsApiKey);
  if (options.maps && missingRequiredMapKey) {
    throw new Error("Missing approved Google Maps API keys for " + appKey + " in the explicitly configured native build environment.");
  }
  const easFirebaseFile = process.env.GOOGLE_SERVICES_JSON?.trim();
  const localFirebasePath = path.join(appRoot(appKey), "google-services.json");
  const localFirebaseFile = fs.existsSync(localFirebasePath) ? "./google-services.json" : undefined;
  const firebaseFile = easFirebaseFile || localFirebaseFile;
  // Every Android build consumes its registered app identity; cloud builds
  // must not substitute a local file for a missing EAS file secret.
  if (nativeBuildPlatform === "android" && !easFirebaseFile) {
    throw new Error("Missing GOOGLE_SERVICES_JSON EAS file secret for " + appKey);
  }
  if (nativeBuildPlatform !== "ios" && firebaseFile) {
    // Validate the selected open descriptor, not a stat/read pair.
    // Never expose file contents or credential values in errors.
    let fd;
    try {
      fd = fs.openSync(easFirebaseFile || localFirebasePath, "r");
    } catch {
      throw new Error("Missing GOOGLE_SERVICES_JSON EAS file secret for " + appKey);
    }
    let firebase;
    try {
      if (!fs.fstatSync(fd).isFile()) throw new Error("Missing GOOGLE_SERVICES_JSON EAS file secret for " + appKey);
      try { firebase = JSON.parse(fs.readFileSync(fd, "utf8")); }
      catch { throw new Error("Invalid GOOGLE_SERVICES_JSON file for " + appKey); }
    } finally { fs.closeSync(fd); }
    const clients = Array.isArray(firebase?.client) ? firebase.client.filter(
      client => client?.client_info?.android_client_info?.package_name === app.androidPackage,
    ) : [];
    if (clients.length !== 1) throw new Error("GOOGLE_SERVICES_JSON Android package mismatch for " + appKey);
    if (clients[0].client_info.mobilesdk_app_id !== app.firebaseAndroidAppId) {
      throw new Error("GOOGLE_SERVICES_JSON Firebase app identity mismatch for " + appKey);
    }
    if (firebase?.project_info?.project_id !== FIREBASE_PROJECT.id ||
        String(firebase?.project_info?.project_number ?? "") !== FIREBASE_PROJECT.number) {
      throw new Error("GOOGLE_SERVICES_JSON Firebase project mismatch for " + appKey);
    }
  }
  const android = {
    package: app.androidPackage,
    // Contact selection never writes back to the phone's address book.
    ...(["customer", "merchant"].includes(appKey)
      ? { blockedPermissions: ["android.permission.WRITE_CONTACTS"] } : {}),
    ...(firebaseFile ? { googleServicesFile: firebaseFile } : {}),
    ...(adaptiveIcon ? { adaptiveIcon: { foregroundImage: adaptiveIcon, backgroundColor: "#FFFFFF" } } : {}),
  };

  return {
    name: app.name,
    slug: app.slug,
    owner: app.owner,
    platforms: options.web ? ["ios", "android", "web"] : ["ios", "android"],
    scheme: app.scheme,
    version: app.version,
    icon,
    ...(options.web ? { web: { bundler: "metro", output: "single", favicon: icon } } : {}),
    runtimeVersion: { policy: "appVersion" },
    updates: {
      url: "https://u.expo.dev/" + app.projectId,
      checkAutomatically: "ON_LOAD",
      fallbackToCacheTimeout: 0,
    },
    orientation: "portrait",
    userInterfaceStyle: "automatic",
    android,
    ios: { bundleIdentifier: app.iosBundleIdentifier, supportsTablet: false },
    plugins: [
      ...buildPlugins(appKey, { cameraMode, locationMode, web: options.web }),
      ...(options.maps && (androidMapsApiKey || iosMapsApiKey) ? [["react-native-maps", {
        ...(androidMapsApiKey ? { androidGoogleMapsApiKey: androidMapsApiKey } : {}),
        ...(iosMapsApiKey ? { iosGoogleMapsApiKey: iosMapsApiKey } : {}),
      }]] : []),
    ],
    experiments: { typedRoutes: true },
    extra: {
      appKey,
      sourceRepo: "samrim",
      eas: { projectId: app.projectId },
    },
  };
}

module.exports = { defineBthwaniExpoApp };
