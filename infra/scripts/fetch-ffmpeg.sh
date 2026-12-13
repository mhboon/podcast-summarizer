#!/usr/bin/env bash
# Puts a pinned static ffmpeg in layers/ffmpeg/bin/ for the audio Lambda (x86_64, Linux).
#
# The archive must match the md5 the publisher lists for this release. That catches a changed or damaged download
# (the release is replaced when a new version comes out, and then this fails until someone has read the notes and
# updated the version and checksum together). md5 is weak against someone who can forge files, so the sha256 of
# what was actually used is printed in the log; to harden the pin, replace FFMPEG_MD5 by that sha256 and use sha256sum.
set -euo pipefail

FFMPEG_VERSION="7.0.2" # documentation only: the URL serves the current release
FFMPEG_URL="https://johnvansickle.com/ffmpeg/releases/ffmpeg-release-amd64-static.tar.xz"
FFMPEG_MD5="7fa72b652e19bf84c9461e332ea1cdf3"

here="$(cd "$(dirname "$0")/.." && pwd)"
dest="$here/layers/ffmpeg/bin"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

# FFMPEG_ARCHIVE is for trying this script on a file you already have; the checksum is still checked.
if [ -n "${FFMPEG_ARCHIVE:-}" ]; then
  cp "$FFMPEG_ARCHIVE" "$tmp/ffmpeg.tar.xz"
else
  curl -fsSL --retry 3 -o "$tmp/ffmpeg.tar.xz" "$FFMPEG_URL"
fi
echo "$FFMPEG_MD5  $tmp/ffmpeg.tar.xz" | md5sum -c - >&2 || { echo "fetch-ffmpeg: the archive does not match the pinned checksum. If a new release came out, read its notes and update FFMPEG_VERSION and FFMPEG_MD5 together." >&2; exit 1; }
echo "fetch-ffmpeg: ffmpeg $FFMPEG_VERSION archive sha256 $(sha256sum "$tmp/ffmpeg.tar.xz" | cut -d' ' -f1)" >&2
tar -xf "$tmp/ffmpeg.tar.xz" -C "$tmp" --strip-components=1 --wildcards '*/ffmpeg'
mkdir -p "$dest"
install -m 0755 "$tmp/ffmpeg" "$dest/ffmpeg"
"$dest/ffmpeg" -version | head -1
