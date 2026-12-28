/** What a file will actually do. Pure, so the browser counts a file exactly as the server does. */
export interface FileCounts {
  totalRows: number;
  /** Exact duplicates: the account already holds these. */
  duplicateCount: number;
  errorCount: number;
  /**
   * Rows with no exact duplicate that the import still will not simply add: possible duplicates it
   * holds for Review, and rows somebody deleted or left out before.
   */
  setAsideCount: number;
  /** Of those, the possible duplicates: the ones somebody still decides, here or in Review. */
  possibleCount: number;
  /** Rows that will arrive. */
  willImport: number;
}

/** From the very preview the import reads, so the figure on the button is the figure that arrives. */
export function fileCounts(preview: {
  totalRows: number;
  duplicateCount: number;
  errorCount: number;
  setAside?: readonly { kind: string }[];
}): FileCounts {
  const setAside = preview.setAside ?? [];
  const setAsideCount = setAside.length;
  return {
    totalRows: preview.totalRows,
    duplicateCount: preview.duplicateCount,
    errorCount: preview.errorCount,
    setAsideCount,
    possibleCount: setAside.filter((row) => row.kind === 'possible_duplicate').length,
    willImport: Math.max(0, preview.totalRows - preview.duplicateCount - setAsideCount - preview.errorCount),
  };
}
