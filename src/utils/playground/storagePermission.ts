import { Alert, Platform, PermissionsAndroid } from "react-native";
import AsyncStorage from "@react-native-async-storage/async-storage";
import { STORAGE_KEYS } from "../../constants/StorageKeys";

export async function ensureStoragePermission(): Promise<boolean> {
  if (Platform.OS === "web") return true;

  const stored = await AsyncStorage.getItem(STORAGE_KEYS.playgroundStoragePermission);
  if (stored === "granted") return true;

  if (Platform.OS === "android") {
    const sdkInt = typeof Platform.Version === "number" ? Platform.Version : parseInt(String(Platform.Version), 10);
    if (Number.isFinite(sdkInt) && sdkInt < 33) {
      try {
        const granted = await PermissionsAndroid.request(
          PermissionsAndroid.PERMISSIONS.WRITE_EXTERNAL_STORAGE,
          {
            title: "Storage permission",
            message: "Learn P5 needs storage access to save captured frames and sketch screenshots to your device.",
            buttonPositive: "Allow",
            buttonNegative: "Deny",
            buttonNeutral: "Ask later",
          }
        );
        if (granted === PermissionsAndroid.RESULTS.GRANTED) {
          await AsyncStorage.setItem(STORAGE_KEYS.playgroundStoragePermission, "granted");
          return true;
        }
        if (granted === PermissionsAndroid.RESULTS.DENIED) {
          // Don't persist a hard denial on "Deny" so we can ask again later.
          return false;
        }
        // NEVER_ASK_AGAIN or other
        await AsyncStorage.setItem(STORAGE_KEYS.playgroundStoragePermission, "denied");
        return false;
      } catch {
        // fall through to explicit consent prompt
      }
    }
  }

  return new Promise((resolve) => {
    Alert.alert(
      "Storage permission",
      "Allow Learn P5 to save captured frames and sketch screenshots to your device?",
      [
        {
          text: "Not now",
          style: "cancel",
          onPress: () => resolve(false),
        },
        {
          text: "Don't allow",
          onPress: async () => {
            await AsyncStorage.setItem(STORAGE_KEYS.playgroundStoragePermission, "denied");
            resolve(false);
          },
        },
        {
          text: "Allow",
          onPress: async () => {
            await AsyncStorage.setItem(STORAGE_KEYS.playgroundStoragePermission, "granted");
            resolve(true);
          },
        },
      ]
    );
  });
}

export async function resetStoragePermission(): Promise<void> {
  await AsyncStorage.removeItem(STORAGE_KEYS.playgroundStoragePermission);
}
