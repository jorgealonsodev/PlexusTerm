import { useEffect, useState } from "react";
import { imageType } from "../viewer/markdown";

/** Room kept between the pointer and the preview, and around the window's edges. */
const GAP = 12;
/** The preview's largest size; a smaller image keeps its own. */
export const PREVIEW_MAX = { width: 360, height: 270 };

export type ReadImage = (path: string) => Promise<ArrayBuffer>;

export interface ImagePreviewAt {
  path: string;
  /** The pointer, in window coordinates. */
  x: number;
  y: number;
}

/** An object URL of the image file `path`, null until it is read (or when it cannot be). */
function useImageUrl(path: string, read: ReadImage): string | null {
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    let made: string | null = null;
    setUrl(null);
    read(path).then(
      (bytes) => {
        if (!live) return;
        made = URL.createObjectURL(new Blob([bytes], { type: imageType(path) }));
        setUrl(made);
      },
      () => {},
    );
    return () => {
      live = false;
      if (made) URL.revokeObjectURL(made);
    };
  }, [path, read]);
  return url;
}

/**
 * A preview of a pasted image next to the pointer, over its `[Image #N]` placeholder. Shown only
 * once the image is read; nothing is shown when it cannot be.
 */
export function ImagePreview({ at, read }: { at: ImagePreviewAt; read: ReadImage }) {
  const url = useImageUrl(at.path, read);
  if (!url) return null;
  // Below and right of the pointer, flipped to the other side where the window ends.
  const left = at.x + GAP + PREVIEW_MAX.width > window.innerWidth ? Math.max(GAP, at.x - GAP - PREVIEW_MAX.width) : at.x + GAP;
  const top = at.y + GAP + PREVIEW_MAX.height > window.innerHeight ? Math.max(GAP, at.y - GAP - PREVIEW_MAX.height) : at.y + GAP;
  return (
    <div className="image-preview" style={{ left, top }} role="tooltip">
      <img src={url} alt="" style={{ maxWidth: PREVIEW_MAX.width, maxHeight: PREVIEW_MAX.height }} />
    </div>
  );
}
