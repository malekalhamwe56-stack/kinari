import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);

export interface ProbeResult { durationMs: number; width: number; height: number; videoCodec: string; hasAudio: boolean; hasVideo: boolean; formatName: string }
export interface Rendition { name: 'mp4_720' | 'mp4_480' | 'poster' | 'thumb'; file: string; bytes: number; width?: number; height?: number; durationMs?: number; codec?: string }
export interface ProcessOutput { dir: string; probe: ProbeResult; renditions: Rendition[]; frames: string[] }

export class VideoRejected extends Error { constructor(public readonly reason: string) { super(reason); } }

/**
 * ffmpeg based processing. In production run this worker in a locked-down container (no network,
 * read-only FS, CPU/memory limits) because inputs are untrusted media files.
 */
export class FfmpegProcessor {
  constructor(private opts: { ffmpeg?: string; ffprobe?: string; maxDurationMs: number; timeoutMs?: number } = { maxDurationMs: 30_000 }) {}

  async probe(file: string): Promise<ProbeResult> {
    let out: string;
    try {
      ({ stdout: out } = await run(this.opts.ffprobe ?? 'ffprobe', ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', file], { timeout: 20_000, maxBuffer: 4_000_000 }));
    } catch { throw new VideoRejected('unreadable_media'); }
    const j = JSON.parse(out);
    const v = (j.streams ?? []).find((s: any) => s.codec_type === 'video');
    if (!v) throw new VideoRejected('no_video_stream');
    const durationMs = Math.round(Number(j.format?.duration ?? v.duration ?? 0) * 1000);
    return { durationMs, width: v.width, height: v.height, videoCodec: v.codec_name, hasAudio: (j.streams ?? []).some((s: any) => s.codec_type === 'audio'), hasVideo: true, formatName: j.format?.format_name ?? '' };
  }

  /** Transcodes to H.264/AAC MP4 (fast-start for streaming), strips ALL metadata (incl. GPS), makes poster + thumbnail + moderation frames. */
  async process(input: string, trim?: { startMs: number; endMs: number }): Promise<ProcessOutput> {
    const probe = await this.probe(input);
    if (probe.durationMs < 1000) throw new VideoRejected('too_short');
    const effective = trim ? Math.min(trim.endMs, probe.durationMs) - Math.max(0, trim.startMs) : probe.durationMs;
    if (effective < 1000) throw new VideoRejected('too_short');
    if (effective > this.opts.maxDurationMs + 500 && !trim) throw new VideoRejected('too_long');
    if (probe.width < 240 || probe.height < 240) throw new VideoRejected('resolution_too_low');

    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'kinari-vid-'));
    const ff = this.opts.ffmpeg ?? 'ffmpeg';
    const timeout = this.opts.timeoutMs ?? 120_000;
    const cut = trim ? ['-ss', String(Math.max(0, trim.startMs) / 1000), '-t', String(Math.min(effective, this.opts.maxDurationMs) / 1000)] : ['-t', String(this.opts.maxDurationMs / 1000)];
    const common = ['-hide_banner', '-loglevel', 'error', '-y', ...cut, '-i', input, '-map_metadata', '-1', '-map_chapters', '-1', '-threads', '2'];
    const enc = (h: number, crf: string, out: string) => run(ff, [...common,
      '-vf', `scale=-2:'min(${h},ih)':flags=bicubic,format=yuv420p`, '-c:v', 'libx264', '-preset', 'veryfast', '-crf', crf, '-profile:v', 'main',
      '-movflags', '+faststart', ...(probe.hasAudio ? ['-c:a', 'aac', '-b:a', '96k', '-ac', '2'] : ['-an']), path.join(dir, out)], { timeout });
    try {
      await enc(720, '24', 'v720.mp4');
      await enc(480, '27', 'v480.mp4');
      await run(ff, ['-hide_banner', '-loglevel', 'error', '-y', '-i', path.join(dir, 'v720.mp4'), '-ss', '0.5', '-frames:v', '1', '-vf', 'scale=720:-2', '-map_metadata', '-1', path.join(dir, 'poster.jpg')], { timeout });
      await run(ff, ['-hide_banner', '-loglevel', 'error', '-y', '-i', path.join(dir, 'v480.mp4'), '-ss', '0.5', '-frames:v', '1', '-vf', 'scale=160:-2', '-map_metadata', '-1', path.join(dir, 'thumb.jpg')], { timeout });
      // three evenly spaced frames for the moderation model
      const out720 = await this.probe(path.join(dir, 'v720.mp4'));
      const frames: string[] = [];
      for (const [i, frac] of [0.1, 0.5, 0.9].entries()) {
        const f = path.join(dir, `frame${i}.jpg`);
        await run(ff, ['-hide_banner', '-loglevel', 'error', '-y', '-ss', String((out720.durationMs / 1000) * frac), '-i', path.join(dir, 'v720.mp4'), '-frames:v', '1', '-vf', 'scale=512:-2', f], { timeout });
        frames.push(f);
      }
      const stat = async (n: Rendition['name'], f: string, extra: Partial<Rendition> = {}): Promise<Rendition> => ({ name: n, file: path.join(dir, f), bytes: (await fs.stat(path.join(dir, f))).size, ...extra });
      const p480 = await this.probe(path.join(dir, 'v480.mp4'));
      return {
        dir, probe, frames,
        renditions: [
          await stat('mp4_720', 'v720.mp4', { width: out720.width, height: out720.height, durationMs: out720.durationMs, codec: out720.videoCodec }),
          await stat('mp4_480', 'v480.mp4', { width: p480.width, height: p480.height, durationMs: p480.durationMs, codec: p480.videoCodec }),
          await stat('poster', 'poster.jpg'), await stat('thumb', 'thumb.jpg'),
        ],
      };
    } catch (e) {
      await fs.rm(dir, { recursive: true, force: true });
      if (e instanceof VideoRejected) throw e;
      throw new Error(`ffmpeg failed: ${String((e as Error).message).slice(0, 200)}`);
    }
  }
}
