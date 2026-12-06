import { Platform } from 'react-native';

import type { TranscriptCacheFileSystem } from './persistentTranscriptPageCacheFileStore';

const NATIVE_DIRECTORY = 'happier-transcript-cache';
/** Fewer streams on phones, where storage is tighter. */
export const MAX_CACHED_STREAMS_NATIVE = 40;

export type ExpoFileSystemModule = typeof import('expo-file-system');

function loadExpoFileSystem(): ExpoFileSystemModule | null {
    try {
        // Loaded lazily so web bundles and unit tests never touch the native module.
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        return require('expo-file-system') as ExpoFileSystemModule;
    } catch {
        return null;
    }
}

export function createExpoTranscriptCacheFileSystem(
    expo: Pick<ExpoFileSystemModule, 'Directory' | 'File' | 'Paths'> | null = loadExpoFileSystem(),
): TranscriptCacheFileSystem | null {
    if (!expo) return null;
    const { Directory, File, Paths } = expo;
    // The cache directory is not backed up (iCloud, Android Auto Backup) and the OS may empty it at
    // any time; every operation below treats a missing folder or file as an empty cache.
    const directory = new Directory(Paths.cache, NATIVE_DIRECTORY);
    deleteLegacyDocumentsDirectory(expo);
    const ensureDirectory = () => {
        if (!directory.exists) directory.create({ intermediates: true, idempotent: true });
    };
    return {
        readText: async (name) => {
            const file = new File(directory, name);
            try {
                if (!file.exists) return null;
                return await file.text();
            } catch (error) {
                if (!file.exists) return null;
                throw error;
            }
        },
        writeText: async (name, text) => {
            ensureDirectory();
            const file = new File(directory, name);
            if (!file.exists) file.create({ intermediates: true, overwrite: true });
            file.write(text);
        },
        remove: async (name) => {
            const file = new File(directory, name);
            try {
                if (file.exists) file.delete();
            } catch (error) {
                if (file.exists) throw error;
            }
        },
        rename: async (from, to) => {
            new File(directory, from).rename(to);
        },
        list: async () => {
            if (!directory.exists) return [];
            return directory.list().filter((entry) => entry instanceof File).map((entry) => entry.name);
        },
    };
}

/** Earlier builds kept the cache in the documents directory, which is backed up. Best effort. */
function deleteLegacyDocumentsDirectory(expo: Pick<ExpoFileSystemModule, 'Directory' | 'Paths'>): void {
    try {
        const legacy = new expo.Directory(expo.Paths.document, NATIVE_DIRECTORY);
        if (legacy.exists) legacy.delete();
    } catch {
        // Tried again on the next start.
    }
}

/** Deletes every cached transcript file on a native device (logout). Never throws. */
export function clearNativeTranscriptPageCacheFiles(): void {
    if (Platform.OS === 'web') return;
    const expo = loadExpoFileSystem();
    if (!expo) return;
    try {
        const directory = new expo.Directory(expo.Paths.cache, NATIVE_DIRECTORY);
        if (directory.exists) directory.delete();
    } catch {
        // A later write recreates the directory.
    }
    deleteLegacyDocumentsDirectory(expo);
}
