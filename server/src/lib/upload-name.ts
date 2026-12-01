/**
 * The names of uploaded files, as UTF-8.
 *
 * A multipart `filename="röst.wav"` is UTF-8 bytes from every client that exists (browsers,
 * Node's fetch, curl), but busboy reads the parameter as Latin-1 unless told otherwise, and
 * multer 1.x has no way to tell it (`defParamCharset`). The name then arrives as `rÃ¶st.wav`
 * and was stored like that. `uploadName` undoes it; `utf8Names` wraps a multer configuration
 * so every file's `originalname` is right before the storage or the route sees it. Every
 * `multer(...)` in the server goes through `utf8Names` (`test/upload-name.test.ts` checks).
 *
 * A name sent as RFC 5987 `filename*=UTF-8''r%C3%B6st.wav` (the native app) is already right
 * and is left alone: its Latin-1 bytes (`r F6 st`) are not UTF-8.
 *
 * Names are stored composed (NFC): macOS hands out decomposed file names ("o" + U+0308), and
 * the same file must not get two different names depending on who uploaded it.
 */
import type { Options } from 'multer';

const utf8 = new TextDecoder('utf-8', { fatal: true });

export function uploadName(name: string): string {
  let out = name;
  // Only a string of code units ≤ 0xFF can be Latin-1-decoded bytes.
  if (/[\u0080-ÿ]/.test(name) && !/[^\u0000-ÿ]/.test(name)) {
    try {
      out = utf8.decode(Buffer.from(name, 'latin1'));
    } catch {
      // Not UTF-8 bytes: the name really is these characters.
    }
  }
  return out.normalize('NFC');
}

/** The multer options with every uploaded file's `originalname` read as UTF-8. */
export function utf8Names(options: Options = {}): Options {
  const inner = options.fileFilter;
  return {
    ...options,
    fileFilter(req, file, cb) {
      // The filter runs first, on the object the storage and the route get.
      file.originalname = uploadName(file.originalname);
      if (inner) inner(req, file, cb);
      else cb(null, true);
    },
  };
}
