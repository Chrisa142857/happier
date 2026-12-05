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
    const directory = new Directory(Paths.document, NATIVE_DIRECTORY);
    const ensureDirectory = () => {
        if (!directory.exists) directory.create({ intermediates: true, idempotent: true });
    };
    return {
        readText: async (name) => {
            const file = new File(directory, name);
            if (!file.exists) return null;
            return file.text();
        },
        writeText: async (name, text) => {
            ensureDirectory();
            const file = new File(directory, name);
            if (!file.exists) file.create({ intermediates: true, overwrite: true });
            file.write(text);
        },
        remove: async (name) => {
            const file = new File(directory, name);
            if (file.exists) file.delete();
        },
    };
}

/** Deletes every cached transcript file on a native device (logout). Never throws. */
export function clearNativeTranscriptPageCacheFiles(): void {
    if (Platform.OS === 'web') return;
    const expo = loadExpoFileSystem();
    if (!expo) return;
    try {
        const directory = new expo.Directory(expo.Paths.document, NATIVE_DIRECTORY);
        if (directory.exists) directory.delete();
    } catch {
        // A later write recreates the directory.
    }
}
