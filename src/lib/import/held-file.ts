/**
 * A file the browser has uploaded and the server holds until it is imported. Pure, so the screen
 * and the routes share the exact strings.
 */

/** The `code` beside a 410 when the held bytes are gone: swept from DATA_DIR/tmp, or imported. */
export const STAGED_FILE_MISSING = 'staged_file_missing' as const;

/** Said wherever that happens, always beside a control to choose the file again. */
export const STAGED_FILE_GONE_SENTENCE = 'This file is no longer held on the server. Choose it again.';
