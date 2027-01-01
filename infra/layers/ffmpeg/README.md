# ffmpeg layer

The audio Lambda cuts and joins audio with its own small ffmpeg: about 5 MB, static, audio only. It is not committed:
`scripts/build-ffmpeg.sh` downloads the ffmpeg and LAME (MP3 encoder) source, checks both against the sha256 in the script,
compiles them in a minute or two and puts the program in `bin/ffmpeg` (ignored by git). The same source and compiler give the same
file, so a deploy without changes makes no new layer. The deploy workflow runs the script, runs the tests with the result, and sets
`REQUIRE_FFMPEG=1`, so a deploy without the program fails at synth instead of shipping a function that cannot work. Lambda mounts
the layer at `/opt`, so the program ends up at `/opt/bin/ffmpeg`. Pull requests build and test it too (job `ffmpeg` in `ci.yml`).

ffmpeg reads files made by strangers, so there are two limits on it:
- **The build** has only the formats and codecs podcasts use. No network, no video or image decoders, no playlists.
- **The command line** (`lambda/audio/ffmpeg.ts`) names the same formats and codecs in a whitelist for every input.

To accept another format or codec, add it in both places.

The same script also builds `layers/ffmpeg-picture/bin/ffmpeg` for the garden photos (`lambda/nest/picture.ts`): it decodes H.264 and
writes JPEG, and nothing else. It is a separate program so that the audio Lambda never gets a video decoder; its input comes only
from the person's own cameras.

## Updating

The workflow `ffmpeg-release.yml` looks every Monday at the release tags of ffmpeg itself and fails, which GitHub mails to the
owner, when there is a newer release than the pinned one. Then:

1. Read the changelog and https://ffmpeg.org/security.html.
2. Download the new `.tar.xz` and its `.asc` from https://ffmpeg.org/releases/ and check them: `gpg --verify` must name the key
   `FCF9 86EA 15E6 E293 A564 4F10 B432 2F04 D676 58D8` (https://ffmpeg.org/download.html, "Release Verification").
3. Put the version and the archive's sha256 in the script, run it, and run the tests with `FFMPEG_PATH` set to the new program.
4. Look at https://lame.sourceforge.io for a newer LAME as well; the weekly check does not watch it (LAME only gets decoded sound).
