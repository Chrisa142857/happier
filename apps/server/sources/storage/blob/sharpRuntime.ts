import type sharpModule from "sharp";

type SharpFactory = typeof sharpModule;

let sharpPromise: Promise<SharpFactory> | null = null;

// Sharp and libvips cost several MB of resident memory, and most relays never
// process an image, so load them on first use instead of at startup.
export function loadSharp(): Promise<SharpFactory> {
    sharpPromise ??= import("sharp").then((mod) => ((mod as { default?: SharpFactory }).default ?? (mod as unknown as SharpFactory)));
    sharpPromise.catch(() => { sharpPromise = null; });
    return sharpPromise;
}
