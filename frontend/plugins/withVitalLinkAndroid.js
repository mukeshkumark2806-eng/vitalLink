const fs = require("fs");
const path = require("path");
const { AndroidConfig, withAndroidManifest } = require("expo/config-plugins");

const ANDROID_PERMISSIONS = [
  "android.permission.POST_NOTIFICATIONS",
  "android.permission.SEND_SMS",
  "android.permission.CALL_PHONE",
  "android.permission.VIBRATE",
  "android.permission.RECEIVE_BOOT_COMPLETED",
  "android.permission.WAKE_LOCK",
  "android.permission.ACCESS_NETWORK_STATE",
  "android.permission.BLUETOOTH",
  "android.permission.BLUETOOTH_ADMIN",
  "android.permission.ACCESS_FINE_LOCATION",
  "android.permission.BLUETOOTH_SCAN",
  "android.permission.BLUETOOTH_CONNECT",
];

module.exports = function withVitalLinkAndroid(config) {
  const projectRoot = config._internal?.projectRoot || process.cwd();
  const googleServicesPath = path.join(projectRoot, "google-services.json");
  if (fs.existsSync(googleServicesPath)) {
    config.android = {
      ...(config.android || {}),
      googleServicesFile: "./google-services.json",
    };
  }

  config = AndroidConfig.Permissions.withPermissions(config, ANDROID_PERMISSIONS);

  config = withAndroidManifest(config, (modConfig) => {
    const manifest = modConfig.modResults.manifest;
    if (!Array.isArray(manifest["uses-feature"])) {
      manifest["uses-feature"] = [];
    }
    const ensureFeature = (name) => {
      const exists = manifest["uses-feature"].some((f) => f?.$?.["android:name"] === name);
      if (!exists) {
        manifest["uses-feature"].push({
          $: {
            "android:name": name,
            "android:required": "false",
          },
        });
      }
    };
    ensureFeature("android.hardware.telephony");
    ensureFeature("android.hardware.bluetooth_le");

    if (Array.isArray(manifest["uses-permission"])) {
      for (const perm of manifest["uses-permission"]) {
        const pname = perm?.$?.["android:name"];
        if (
          pname === "android.permission.BLUETOOTH" ||
          pname === "android.permission.BLUETOOTH_ADMIN" ||
          pname === "android.permission.ACCESS_FINE_LOCATION"
        ) {
          perm.$["android:maxSdkVersion"] = "30";
        }
        if (pname === "android.permission.BLUETOOTH_SCAN") {
          perm.$["android:usesPermissionFlags"] = "neverForLocation";
        }
      }
    }
    return modConfig;
  });

  return config;
};
