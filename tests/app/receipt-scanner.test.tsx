// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { SCANNER_AUTO_ACCEPT_MS } from '@/lib/warranty/ocr/onnx/constants';
import {
  ReceiptUploader,
  SCANNER_NO_PAPER_MESSAGE,
  SCANNER_PREPARING_MESSAGE,
  SCANNER_UNAVAILABLE_MESSAGE,
} from '@/components/warranty/ReceiptUploader';
import * as scanModule from '@/lib/scanner/scan';

const CORRECTED = new File(['corrected-bytes'], 'receipt.jpg', { type: 'image/jpeg' });

function stageResponse(mime = 'image/jpeg', name = 'receipt.jpg', stagingId = 's1') {
  return {
    ok: true,
    json: async () => ({
      staged: [{ stagingId, originalFilename: name, mime, sizeBytes: 12, sha256: 'a'.repeat(64) }],
    }),
  } as Response;
}

function quad() {
  return {
    topLeft: { x: 10, y: 10 },
    topRight: { x: 90, y: 12 },
    bottomRight: { x: 92, y: 90 },
    bottomLeft: { x: 8, y: 88 },
  };
}

let urls = 0;
const revoked: string[] = [];

beforeEach(() => {
  urls = 0;
  revoked.length = 0;
  (URL as unknown as { createObjectURL: (b: Blob) => string }).createObjectURL = vi.fn(() => {
    urls += 1;
    return `blob:mock-${urls}`;
  });
  (URL as unknown as { revokeObjectURL: (u: string) => void }).revokeObjectURL = vi.fn((url: string) => {
    revoked.push(url);
  });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function pick(container: HTMLElement, files: File[]): void {
  const input = container.querySelector('input[type="file"]') as HTMLInputElement;
  fireEvent.change(input, { target: { files } });
}

describe('MUST-8.11: the state machine between the pick and the upload', () => {
  it('sends a PDF straight to upload with the original file and never calls the scanner', async () => {
    const spy = vi.spyOn(scanModule, 'scanReceiptFile');
    const fetchMock = vi.fn().mockResolvedValue(stageResponse('application/pdf', 'manual.pdf'));
    vi.stubGlobal('fetch', fetchMock);
    const { container } = render(<ReceiptUploader onStagedChange={vi.fn()} />);
    const pdf = new File(['%PDF-1.4'], 'manual.pdf', { type: 'application/pdf' });
    pick(container, [pdf]);
    await screen.findByText('manual.pdf');
    expect(spy).not.toHaveBeenCalled();
    const body = fetchMock.mock.calls[0][1].body as FormData;
    expect(body.getAll('file')[0]).toBe(pdf);
  });

  it('renders both panes and a countdown for an image with a valid quad', async () => {
    vi.spyOn(scanModule, 'scanReceiptFile').mockResolvedValue({
      file: CORRECTED,
      corrected: { url: 'blob:corrected', quad: quad(), sourceWidth: 100, sourceHeight: 100 },
    });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(stageResponse()));
    const { container } = render(<ReceiptUploader onStagedChange={vi.fn()} />);
    pick(container, [new File(['jpeg'], 'receipt.jpg', { type: 'image/jpeg' })]);
    expect(await screen.findByTestId('scan-preview-original')).toBeTruthy();
    expect(screen.getByTestId('scan-preview-corrected')).toBeTruthy();
    expect(screen.getByText(/Using the straightened photo in \d seconds?/)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Use this' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Use the original' })).toBeTruthy();
  });

  it('uploads the corrected blob when the countdown expires', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    vi.spyOn(scanModule, 'scanReceiptFile').mockResolvedValue({
      file: CORRECTED,
      corrected: { url: 'blob:corrected', quad: quad(), sourceWidth: 100, sourceHeight: 100 },
    });
    const fetchMock = vi.fn().mockResolvedValue(stageResponse());
    vi.stubGlobal('fetch', fetchMock);
    const { container } = render(<ReceiptUploader onStagedChange={vi.fn()} />);
    pick(container, [new File(['jpeg'], 'receipt.jpg', { type: 'image/jpeg' })]);
    await vi.waitFor(() => expect(screen.queryByTestId('scan-preview-original')).toBeTruthy());
    await vi.advanceTimersByTimeAsync(SCANNER_AUTO_ACCEPT_MS + 50);
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalled());
    expect((fetchMock.mock.calls[0][1].body as FormData).getAll('file')[0]).toBe(CORRECTED);
  });

  it('starts the countdown at 8 seconds and counts down once a second', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    vi.spyOn(scanModule, 'scanReceiptFile').mockResolvedValue({
      file: CORRECTED,
      corrected: { url: 'blob:corrected', quad: quad(), sourceWidth: 100, sourceHeight: 100 },
    });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(stageResponse()));
    const { container } = render(<ReceiptUploader onStagedChange={vi.fn()} />);
    pick(container, [new File(['jpeg'], 'receipt.jpg', { type: 'image/jpeg' })]);
    await vi.waitFor(() => expect(screen.queryByTestId('scan-preview-original')).toBeTruthy());
    expect(screen.getByText('Using the straightened photo in 8 seconds')).toBeTruthy();
    await act(async () => { await vi.advanceTimersByTimeAsync(1100); });
    expect(screen.getByText('Using the straightened photo in 7 seconds')).toBeTruthy();
    await act(async () => { await vi.advanceTimersByTimeAsync(5900); });
    expect(screen.getByText('Using the straightened photo in 1 second')).toBeTruthy();
  });

  it('keeps the auto-accept at 8000 ms', async () => {
    expect(SCANNER_AUTO_ACCEPT_MS).toBe(8000);
    vi.useFakeTimers({ shouldAdvanceTime: true });
    vi.spyOn(scanModule, 'scanReceiptFile').mockResolvedValue({
      file: CORRECTED,
      corrected: { url: 'blob:corrected', quad: quad(), sourceWidth: 100, sourceHeight: 100 },
    });
    const fetchMock = vi.fn().mockResolvedValue(stageResponse());
    vi.stubGlobal('fetch', fetchMock);
    const { container } = render(<ReceiptUploader onStagedChange={vi.fn()} />);
    pick(container, [new File(['jpeg'], 'receipt.jpg', { type: 'image/jpeg' })]);
    await vi.waitFor(() => expect(screen.queryByTestId('scan-preview-original')).toBeTruthy());
    await vi.advanceTimersByTimeAsync(7800);
    expect(fetchMock).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(400);
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalled());
  });

  it('shows both preview images at the larger size', async () => {
    vi.spyOn(scanModule, 'scanReceiptFile').mockResolvedValue({
      file: CORRECTED,
      corrected: { url: 'blob:corrected', quad: quad(), sourceWidth: 100, sourceHeight: 100 },
    });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(stageResponse()));
    const { container } = render(<ReceiptUploader onStagedChange={vi.fn()} />);
    pick(container, [new File(['jpeg'], 'receipt.jpg', { type: 'image/jpeg' })]);
    const original = await screen.findByAltText('The photo you took');
    const corrected = screen.getByTestId('scan-preview-corrected');
    for (const img of [original, corrected]) {
      expect(img.className).toContain('max-h-64');
      expect(img.className).not.toContain('max-h-40');
    }
  });

  it('Use this uploads immediately and cancels the timer', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    vi.spyOn(scanModule, 'scanReceiptFile').mockResolvedValue({
      file: CORRECTED,
      corrected: { url: 'blob:corrected', quad: quad(), sourceWidth: 100, sourceHeight: 100 },
    });
    const fetchMock = vi.fn().mockResolvedValue(stageResponse());
    vi.stubGlobal('fetch', fetchMock);
    const { container } = render(<ReceiptUploader onStagedChange={vi.fn()} />);
    pick(container, [new File(['jpeg'], 'receipt.jpg', { type: 'image/jpeg' })]);
    fireEvent.click(await screen.findByRole('button', { name: 'Use this' }));
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    await vi.advanceTimersByTimeAsync(SCANNER_AUTO_ACCEPT_MS * 2);
    // Not toHaveBeenCalledTimes(1): the pre-existing OCR poll (POLL_INTERVAL_MS, unrelated
    // to and unmodified by this task) legitimately fires its own fetch to the polling
    // endpoint inside this 8-second window once the stage upload has completed. What this
    // test must prove is that the auto-accept timer, not the poll, was cancelled -- i.e. the
    // stage upload itself never happened a second time.
    const stageUploadCalls = fetchMock.mock.calls.filter(([url]) => url === '/api/warranties/receipts/stage');
    expect(stageUploadCalls).toHaveLength(1);
  });

  it('Use the original uploads the untouched File by identity', async () => {
    vi.spyOn(scanModule, 'scanReceiptFile').mockResolvedValue({
      file: CORRECTED,
      corrected: { url: 'blob:corrected', quad: quad(), sourceWidth: 100, sourceHeight: 100 },
    });
    const fetchMock = vi.fn().mockResolvedValue(stageResponse());
    vi.stubGlobal('fetch', fetchMock);
    const original = new File(['jpeg'], 'receipt.jpg', { type: 'image/jpeg' });
    const { container } = render(<ReceiptUploader onStagedChange={vi.fn()} />);
    pick(container, [original]);
    fireEvent.click(await screen.findByRole('button', { name: 'Use the original' }));
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalled());
    expect((fetchMock.mock.calls[0][1].body as FormData).getAll('file')[0]).toBe(original);
  });
});

describe('MUST-8.15: an upload is never blocked by the scanner', () => {
  it('a scan that returns the original uploads it with NO error rendered', async () => {
    const original = new File(['jpeg'], 'receipt.jpg', { type: 'image/jpeg' });
    vi.spyOn(scanModule, 'scanReceiptFile').mockResolvedValue({ file: original });
    const fetchMock = vi.fn().mockResolvedValue(stageResponse());
    vi.stubGlobal('fetch', fetchMock);
    const { container } = render(<ReceiptUploader onStagedChange={vi.fn()} />);
    pick(container, [original]);
    await screen.findByText('receipt.jpg');
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.queryByTestId('scan-preview-original')).toBeNull();
    expect((fetchMock.mock.calls[0][1].body as FormData).getAll('file')[0]).toBe(original);
  });

  it('a scan that rejects still uploads the original with no error rendered', async () => {
    const original = new File(['jpeg'], 'receipt.jpg', { type: 'image/jpeg' });
    vi.spyOn(scanModule, 'scanReceiptFile').mockRejectedValue(new Error('wasm refused to compile'));
    const fetchMock = vi.fn().mockResolvedValue(stageResponse());
    vi.stubGlobal('fetch', fetchMock);
    const { container } = render(<ReceiptUploader onStagedChange={vi.fn()} />);
    pick(container, [original]);
    await screen.findByText('receipt.jpg');
    expect(screen.queryByRole('alert')).toBeNull();
    expect((fetchMock.mock.calls[0][1].body as FormData).getAll('file')[0]).toBe(original);
  });

  it('surfaces the scanner-unavailable message before falling back to the plain upload', async () => {
    // Same MUST-8.15 scenario as above, but with the stage upload held open so the
    // transient notice can be observed before upload()'s own setNotice(READING_MESSAGE)
    // overwrites it -- proving the message exists at all, not just that it flashes by.
    const original = new File(['jpeg'], 'receipt.jpg', { type: 'image/jpeg' });
    vi.spyOn(scanModule, 'scanReceiptFile').mockRejectedValue(new Error('wasm refused to compile'));
    let resolveFetch!: (value: Response) => void;
    const fetchMock = vi.fn().mockReturnValue(
      new Promise<Response>((resolve) => {
        resolveFetch = resolve;
      }),
    );
    vi.stubGlobal('fetch', fetchMock);
    const { container } = render(<ReceiptUploader onStagedChange={vi.fn()} />);
    pick(container, [original]);

    expect(await screen.findByText(SCANNER_UNAVAILABLE_MESSAGE)).toBeTruthy();

    resolveFetch(stageResponse());
    await screen.findByText('receipt.jpg');
    expect((fetchMock.mock.calls[0][1].body as FormData).getAll('file')[0]).toBe(original);
  });

  /** Spec 2026-09-30 §2.5: a fallback says so instead of uploading in silence. */
  it.each(['no-paper', 'bad-quad'] as const)(
    'says the whole photo is being used when the scan came back %s, and it outlasts the upload',
    async (reason) => {
      const original = new File(['jpeg'], 'receipt.jpg', { type: 'image/jpeg' });
      vi.spyOn(scanModule, 'scanReceiptFile').mockResolvedValue({ file: original, reason });
      const fetchMock = vi.fn().mockResolvedValue(stageResponse());
      vi.stubGlobal('fetch', fetchMock);
      const { container } = render(<ReceiptUploader onStagedChange={vi.fn()} />);
      pick(container, [original]);

      // The tile is there, so upload() has already put READING_MESSAGE on the shared notice.
      await screen.findByText('receipt.jpg');
      expect(screen.getByText(SCANNER_NO_PAPER_MESSAGE)).toBeTruthy();
      expect(SCANNER_NO_PAPER_MESSAGE).toBe("Couldn't find the paper edges, so using the whole photo.");
      expect((fetchMock.mock.calls[0][1].body as FormData).getAll('file')[0]).toBe(original);
    },
  );

  it('says nothing about the edges when the crop was only over the byte cap, and the next pick clears it', async () => {
    const original = new File(['jpeg'], 'receipt.jpg', { type: 'image/jpeg' });
    const scan = vi.spyOn(scanModule, 'scanReceiptFile').mockResolvedValueOnce({ file: original, reason: 'no-paper' });
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(stageResponse())
        .mockResolvedValueOnce(stageResponse('image/jpeg', 'receipt.jpg', 's2')),
    );
    const { container } = render(<ReceiptUploader onStagedChange={vi.fn()} />);
    pick(container, [original]);
    await screen.findByText(SCANNER_NO_PAPER_MESSAGE);

    scan.mockResolvedValueOnce({ file: original, reason: 'too-large' });
    pick(container, [original]);
    // The second tile renders only after decide() has had its say about this scan, so a message
    // it wrongly set would be on screen by now -- not still to come, as it is right after the pick.
    await vi.waitFor(() => expect(screen.getAllByText('receipt.jpg')).toHaveLength(2));
    expect(scan).toHaveBeenCalledTimes(2);
    expect(screen.queryByText(SCANNER_NO_PAPER_MESSAGE)).toBeNull();
  });
});

describe('F5 (v1.8.0): scanner progress text', () => {
  it('shows a message about the first-use download while the scan is in flight', async () => {
    // Not a spinner (v1.8.0 spec, Task 7): loadScanner() itself now guards against a double
    // injection; this is the separate, purely cosmetic half -- telling the household member
    // why a photo pick can pause for several seconds the first time.
    let resolveScan!: (value: { file: File }) => void;
    vi.spyOn(scanModule, 'scanReceiptFile').mockReturnValue(
      new Promise((resolve) => {
        resolveScan = resolve;
      }),
    );
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(stageResponse()));
    const original = new File(['jpeg'], 'receipt.jpg', { type: 'image/jpeg' });
    const { container } = render(<ReceiptUploader onStagedChange={vi.fn()} />);
    pick(container, [original]);

    expect(await screen.findByText(SCANNER_PREPARING_MESSAGE)).toBeTruthy();
    // The one always-mounted polite region carries it, not a line mounted with its text.
    const region = screen.getByRole('status');
    expect(region.getAttribute('aria-live')).toBe('polite');
    expect(region.textContent).toContain(SCANNER_PREPARING_MESSAGE);

    resolveScan({ file: original });
    await screen.findByText('receipt.jpg');
  });
});

describe('MUST-8.16 / MUST-8.17: several files, and cleanup', () => {
  it('scans three images one after another and never concurrently', async () => {
    let live = 0;
    let peak = 0;
    vi.spyOn(scanModule, 'scanReceiptFile').mockImplementation(async (file) => {
      live += 1;
      peak = Math.max(peak, live);
      await new Promise((resolve) => setTimeout(resolve, 5));
      live -= 1;
      return { file };
    });
    // One staging id per upload, as the server hands out: three tiles must not share a key.
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(stageResponse('image/jpeg', 'a.jpg', 's1'))
        .mockResolvedValueOnce(stageResponse('image/jpeg', 'b.jpg', 's2'))
        .mockResolvedValueOnce(stageResponse('image/jpeg', 'c.jpg', 's3')),
    );
    const { container } = render(<ReceiptUploader onStagedChange={vi.fn()} />);
    pick(container, [
      new File(['a'], 'a.jpg', { type: 'image/jpeg' }),
      new File(['b'], 'b.jpg', { type: 'image/jpeg' }),
      new File(['c'], 'c.jpg', { type: 'image/jpeg' }),
    ]);
    await vi.waitFor(() => expect(scanModule.scanReceiptFile).toHaveBeenCalledTimes(3));
    expect(peak).toBe(1);
  });

  it('unmounting mid-preview revokes every preview URL and clears the countdown', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    vi.spyOn(scanModule, 'scanReceiptFile').mockResolvedValue({
      file: CORRECTED,
      corrected: { url: 'blob:corrected', quad: quad(), sourceWidth: 100, sourceHeight: 100 },
    });
    const fetchMock = vi.fn().mockResolvedValue(stageResponse());
    vi.stubGlobal('fetch', fetchMock);
    const view = render(<ReceiptUploader onStagedChange={vi.fn()} />);
    pick(view.container, [new File(['jpeg'], 'receipt.jpg', { type: 'image/jpeg' })]);
    await vi.waitFor(() => expect(screen.queryByTestId('scan-preview-original')).toBeTruthy());
    view.unmount();
    await vi.advanceTimersByTimeAsync(SCANNER_AUTO_ACCEPT_MS * 2);
    expect(revoked).toContain('blob:corrected');
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('MUST-8.13: quad validation', () => {
  const work = { width: 100, height: 100 };

  it('accepts a plausible quad', () => {
    expect(scanModule.isUsableQuad(quad(), work.width, work.height)).toBe(true);
  });

  it('rejects a quad whose area is under 8 percent of the frame', () => {
    // 25 x 25 in a 100 x 100 frame: 6.25 percent, a countertop edge rather than paper.
    expect(
      scanModule.isUsableQuad(
        {
          topLeft: { x: 10, y: 10 },
          topRight: { x: 35, y: 10 },
          bottomRight: { x: 35, y: 35 },
          bottomLeft: { x: 10, y: 35 },
        },
        work.width,
        work.height,
      ),
    ).toBe(false);
  });

  it('spec 2026-09-30 §2.5: accepts a tall narrow receipt covering 12 percent of the frame', () => {
    // 20 x 60: a long receipt shot whole. The old quarter-of-the-frame floor refused exactly this.
    expect(
      scanModule.isUsableQuad(
        {
          topLeft: { x: 40, y: 20 },
          topRight: { x: 60, y: 20 },
          bottomRight: { x: 60, y: 80 },
          bottomLeft: { x: 40, y: 80 },
        },
        work.width,
        work.height,
      ),
    ).toBe(true);
  });

  it('spec 2026-09-30 §2.5: rejects a quad covering 99 percent of the frame (the photo border)', () => {
    expect(
      scanModule.isUsableQuad(
        {
          topLeft: { x: 0, y: 0 },
          topRight: { x: 100, y: 0 },
          bottomRight: { x: 100, y: 99 },
          bottomLeft: { x: 0, y: 99 },
        },
        work.width,
        work.height,
      ),
    ).toBe(false);
  });

  it('rejects a sliver whose short side is under 5 percent of the long side', () => {
    expect(
      scanModule.isUsableQuad(
        {
          topLeft: { x: 0, y: 0 },
          topRight: { x: 100, y: 0 },
          bottomRight: { x: 100, y: 3 },
          bottomLeft: { x: 0, y: 3 },
        },
        work.width,
        work.height,
      ),
    ).toBe(false);
  });

  it('rejects a non-convex quad', () => {
    expect(
      scanModule.isUsableQuad(
        {
          topLeft: { x: 0, y: 0 },
          topRight: { x: 100, y: 0 },
          bottomRight: { x: 40, y: 40 },
          bottomLeft: { x: 0, y: 100 },
        },
        work.width,
        work.height,
      ),
    ).toBe(false);
  });

  it('rejects a quad with a NaN corner', () => {
    expect(
      scanModule.isUsableQuad({ ...quad(), topRight: { x: Number.NaN, y: 10 } }, work.width, work.height),
    ).toBe(false);
  });

  it('F4: returns false, does not throw, when a corner is missing entirely', () => {
    // node_modules/jscanify/src/jscanify.js:207-259's getCornerPoints leaves a corner
    // undefined -- never assigned -- when no contour point falls in that quadrant. This is
    // the exact shape it hands back in that case, not a quad with a NaN or out-of-range
    // point. Before the F4 fix, `point.x` on this `undefined` threw a TypeError instead of
    // isUsableQuad returning false.
    const { topRight: _drop, ...rest } = quad();
    expect(() => scanModule.isUsableQuad(rest, work.width, work.height)).not.toThrow();
    expect(scanModule.isUsableQuad(rest, work.width, work.height)).toBe(false);
  });

  it('F4: rejects a quad missing every corner just as cleanly', () => {
    expect(() => scanModule.isUsableQuad({}, work.width, work.height)).not.toThrow();
    expect(scanModule.isUsableQuad({}, work.width, work.height)).toBe(false);
  });
});
