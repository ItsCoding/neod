# TV versions for Jellyfin

The **TV versions** tab of a Jellyfin stack checks every movie against the owner's LG TV (a 2019 webOS 4.x set with the Jellyfin
webOS app) and makes a directly playable copy next to each movie that needs one, with the cheapest fix that works. The original
file is never changed.

The tab shows only for a stack with a service whose image is `jellyfin/jellyfin` (any tag) or `lscr.io/linuxserver/jellyfin`, that
has a media folder (every bind except the ones at `/config` and `/cache`) and passes a GPU device in (`/dev/dri/...`).

## What the tab does

1. **Scan** walks the media folders and probes every video file (`.mkv .mp4 .m4v .webm .avi .mov .ts`; hidden files, `.part`
   files, links and files under 1 MiB are skipped). The result is stored, so the list opens at once next time. A rescan probes only
   files whose size or time changed and forgets files that are gone. A file named like a TV version is never listed as a movie; it
   marks its movie as "has a TV version".
2. The list shows the movies that are **not** "plays directly" (the header counts those), with the reasons, and the status: needs a
   TV version, queued, converting (percent, speed, time left), has a TV version, failed (with the reason).
3. **Make TV version** queues the selected movies. One conversion runs at a time; the queue goes on by itself. **Stop** ends the
   movie in progress (its half-made file is removed) and clears the rest of the queue.
4. **Move into own folder** puts loose movies in a folder of their own (see below).
5. **Delete TV version** removes the copy after a confirm. It removes only a file with the TV-version name next to a listed movie.

## The TV profile

One fixed profile in `apps/server/src/media/tv-profile.ts`; there is no editor.

| | The TV plays |
|---|---|
| Containers | MKV, MP4, TS (TV versions are always MKV) |
| HEVC | Main and Main10, HDR10 and HLG; up to 60 Mbit/s at 4K, 40 Mbit/s up to 1080p |
| H.264 | 8-bit only; up to 50 Mbit/s at 4K, 40 Mbit/s up to 1080p |
| Other video | VP9 (in MKV only; in MP4, MOV, TS or WebM it gets the remux into MKV, everything copied), MPEG-2, MPEG-4 part 2. **Not** AV1 |
| Chroma | 4:2:0 only |
| Audio | AAC, AC3, E-AC3, PCM, MP3, MP2, DTS (DTS-HD MA and DTS:X play their DTS core); FLAC up to 2 channels. **Not** TrueHD, Opus, Vorbis, FLAC above stereo |
| Dolby Vision | no DV; the HDR10/HLG base layer of profiles 7, 8.1, 8.2, 8.4 and 10.1, 10.2, 10.4 plays |
| Limits | at most 3840x2160 and 60 frames per second |

Every file gets one verdict, with all its reasons: **plays directly**, **audio fix**, **video fix** or **refused**. Refused (no
button): Dolby Vision profile 5 and AV1 Dolby Vision 10.0 (no compatible base layer), a picture above 3840x2160, above 60 frames
per second, or no video. A file in a container the TV cannot play (AVI, for example) is an audio fix with nothing to re-encode:
everything is copied into MKV.

## What each fix does and costs

- **Audio fix** (the video is fine): the video is copied bit for bit. Each failing audio track is replaced at the same position by
  E-AC3: up to 5.1 channels kept, more downmixed to 5.1; 640 kbit/s above two channels, 256 kbit/s for mono and stereo. Language,
  title and default/forced flags stay, and the title gets " (TV)". Tracks that pass are copied. Subtitles, fonts, chapters and
  metadata are copied. It takes minutes (bounded by the NAS), needs 1.2 times the movie's size free.
- **Video fix** (AV1, 10-bit H.264, 4:2:2, a bitrate above the TV's limit, other codecs): the first video stream is decoded on the
  GPU where VA-API can (HEVC, VP9, 8-bit H.264) and on the CPU otherwise (AV1, 10-bit H.264), and encoded with `hevc_vaapi`: Main10
  for 10-bit or HDR sources, Main for 8-bit SDR. The bitrate target is 1.6 times the source (at most 45 Mbit/s at 4K, 30 up to
  1080p) with a maximum of 2 times (55 / 38), which keeps the result under the TV's limit; a source above the cap loses some detail
  and its row says so. Colour primaries, transfer and matrix are set from the source (BT.2020 with PQ for HDR10, with HLG for HLG);
  Dolby Vision sources follow their base layer. A video fix also does the audio fix. Expect 1 to 2 hours for a 2-hour 4K movie
  (the AV1 decoding on the CPU is the limit) and much less for 1080p. It needs twice the movie's size free.

Re-encoded streams do not carry the source's muxer statistics tags (`BPS`, `NUMBER_OF_BYTES` and the like), which would state the
old bitrate for the new stream. Text subtitles of an MP4 (`mov_text`) become SRT in the MKV, with their language and flags.
Subtitle tracks Matroska cannot hold (DVB teletext and EIA-608 captions of a broadcast `.ts`, for example) are left out of the TV
version, with the track and the reason in the job log; the movie keeps them. The check after the encode judges the TV's bitrate
limit on the video: the file's bitrate minus the known bitrates of the audio and subtitle tracks, so several lossless audio tracks
do not push a 1080p result over the limit. The video encoder is progressive: an interlaced source (rare: 1080i 4:2:2 or 10-bit
H.264) comes out progressive.

Time and size in the confirm dialog are estimates.

## Where the files go

The copy is `<folder name> - TV.mkv` in the movie's folder. Jellyfin groups versions only when the movie sits in its own folder and
every version's file name starts with the folder name followed by ` - `; it then shows "TV" in its version picker. Jellyfin needs a
**library scan** to see a new file or a removed one: neod does not call Jellyfin.

The file is made as `.<name>.part` first, checked with ffprobe (duration within a second; same number of audio, subtitle and
attachment streams; the expected codec, profile and colour; and the TV would play it directly) and only then renamed. A failed check,
a Stop or a restart removes the `.part`: after start-up neod deletes the `.part` files of its own earlier conversions (the row's
`part_job` is a conversion job of neod's), in a one-off container like every other write; a `.part` from anything else is left
alone. That sweep runs in the background and never delays neod's start: it touches only shares that are mounted and answer within
10 seconds, and a share that is down keeps its rows' `part_job` and is tried again at the next start or the next scan. A row is
read again right before its delete (a conversion that started meanwhile keeps its `.part`), and `part_job` is cleared only after a
confirmed delete or after the `.part` is confirmed gone while the movie itself is visible. A file that appears with the final name
meanwhile is never overwritten. A Convert clicked while a Stop is still cleaning up is refused with a message ("still stopping").

## Developer notes

The migration `0052_media` has the journal `when` 1793500052000, above the migrations of `feat/state-encryption` (51000) and
`feat/drop` (49000). A branch merged after this one moves its migration `when` above 1793500052000, or drizzle skips it silently.

## The folder rule and moving loose movies

A movie is **in its own folder** when its file name (without the extension) is the folder name, or starts with it followed by ` - `
or ` [`, and the folder holds no other video file that is a different movie. Any other movie is **loose**: Jellyfin would list its
TV version as a separate movie (a loose movie's copy is named `<movie name> - TV.mkv`, so copies of different loose movies never
collide). The tab warns about it and offers **Move into own folder**.

The move puts the movie and its sidecars (files starting with `<name>.` or `<name>-`: subtitles, `.nfo`, `-poster.jpg`, ...) into
`<folder>/<name>/`, and the movie's TV version (`<name> - TV.mkv`, made while it was loose) goes along under the same name, which is
the name the folder rule gives it. Nothing else moves. The preview lists every file and its new path. It is refused as a whole, before anything
moves, when the target already exists (in any letter case), when a file to move is a symbolic link, when another video file's name
starts like the movie's, or when the name is empty or hidden. If a rename fails half way, the files already moved go back.

**Jellyfin sees a moved movie as a new item: watched state and metadata you edited by hand may be lost; fetched posters and info
come back.**

## Permissions

neod itself only reads the NAS. Every write (the TV version, its `.part`, a move, a delete) happens in a one-off container from the
stack's own Jellyfin image (pinned by digest), with the Jellyfin service's user (default `1000:1000`), one read-write folder at
`/work`, no network, a low CPU weight, and the neod job id as a label. The NAS export must therefore let that user (uid 1000 by
default) write to the movie folders; if it cannot, the conversion fails with the error and the export needs changing.

## Not built

Jellyfin API calls (library refresh), automatic conversion, series, CPU x265 in the product, a profile editor, deleting or replacing
originals, Dolby Vision profile 5 conversion. The VA-API path is not testable on a development machine: one real conversion of each
kind runs on the NUC at install.
