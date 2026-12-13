# ffmpeg layer

The audio Lambda cuts and joins MP3 with a static ffmpeg build. The binary is not committed: `scripts/fetch-ffmpeg.sh`
downloads a pinned release, checks its sha256 and puts it in `bin/ffmpeg` (ignored by git). The deploy workflow runs it
before `cdk deploy` and sets `REQUIRE_FFMPEG=1`, so a deploy without the binary fails at synth instead of shipping a
function that cannot work. Lambda mounts the layer at `/opt`, so the program ends up at `/opt/bin/ffmpeg`.

To update ffmpeg: read the release notes, change the version and checksum in the script, run it, run the tests.
Dependabot does not see this file, so it is on you; ffmpeg handles untrusted audio, so do not let it age.
