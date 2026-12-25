import AsyncStorage from '@react-native-async-storage/async-storage';
import * as Crypto from 'expo-crypto';
import { clientConfiguration } from './config';
import { createFirebaseAuth } from './firebaseAuth';
import { createProductionApi } from './apiClient';
import { createPublicStoreCache, publicStoreSnapshot } from './publicStoreCache';
import bundledStore from '../../server/config/tamaya.json';
import { startWebApp } from './webApp';

export function createProductionRuntime() {
  startWebApp();
  const config = clientConfiguration();
  const auth = createFirebaseAuth(config);
  const api = createProductionApi({
    baseUrl: config.apiUrl, storeId: config.storeId, auth,
    randomId: () => Crypto.randomUUID(),
    fingerprint: (value) => Crypto.digestStringAsync(Crypto.CryptoDigestAlgorithm.SHA256, value),
    journal: { get: AsyncStorage.getItem, set: AsyncStorage.setItem, remove: AsyncStorage.removeItem },
  });
  const publicStoreCache = createPublicStoreCache({
    baseUrl: config.apiUrl, storeId: config.storeId,
    storage: { get: AsyncStorage.getItem, set: AsyncStorage.setItem, remove: AsyncStorage.removeItem },
  });
  return { auth, api, publicStoreCache, initialStore: publicStoreSnapshot(bundledStore, config.storeId) ?? undefined,
    notificationScope: config.apiUrl + '|' + config.storeId + '|' + config.firebase.projectId };
}
