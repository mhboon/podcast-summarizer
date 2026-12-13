# ffmpeg layer

The audio Lambda cuts and joins MP3 with a static ffmpeg build. The binary is not committed: `scripts/fetch-ffmpeg.sh`
downloads the pinned release, checks it against the md5 the publisher lists (and prints its sha256 in the log) and puts it in `bin/ffmpeg` (ignored by git). The deploy workflow runs it
before `cdk deploy` and sets `REQUIRE_FFMPEG=1`, so a deploy without the binary fails at synth instead of shipping a
function that cannot work. Lambda mounts the layer at `/opt`, so the program ends up at `/opt/bin/ffmpeg`.

To update ffmpeg: read the release notes, change the version and md5 in the script (or, better, pin the sha256 it prints), run it, run the tests.
Dependabot does not see this file, so it is on you; ffmpeg handles untrusted audio, so do not let it age.
