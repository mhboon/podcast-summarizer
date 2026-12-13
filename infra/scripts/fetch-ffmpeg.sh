#!/usr/bin/env bash
# Puts a pinned static ffmpeg in layers/ffmpeg/bin/ for the audio Lambda (x86_64, Linux). Refuses anything whose sha256
# differs from the one below. To update: change the version and the checksum together after reading the release notes.
set -euo pipefail

FFMPEG_VERSION="7.0.2" # documentation only: the URL serves the current release
FFMPEG_URL="https://johnvansickle.com/ffmpeg/releases/ffmpeg-release-amd64-static.tar.xz"
FFMPEG_SHA256="REPLACE_WITH_SHA256_OF_THE_RELEASE_ARCHIVE"

here="$(cd "$(dirname "$0")/.." && pwd)"
dest="$here/layers/ffmpeg/bin"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

if [ "$FFMPEG_SHA256" = "REPLACE_WITH_SHA256_OF_THE_RELEASE_ARCHIVE" ]; then
  echo "fetch-ffmpeg: the checksum is not set yet; pin it first." >&2
  exit 1
fi
curl -fsSL --retry 3 -o "$tmp/ffmpeg.tar.xz" "$FFMPEG_URL"
echo "$FFMPEG_SHA256  $tmp/ffmpeg.tar.xz" | sha256sum -c - >&2 || { echo "fetch-ffmpeg: checksum differs; the release changed. Review it and update the script." >&2; exit 1; }
tar -xf "$tmp/ffmpeg.tar.xz" -C "$tmp" --strip-components=1 --wildcards '*/ffmpeg'
mkdir -p "$dest"
install -m 0755 "$tmp/ffmpeg" "$dest/ffmpeg"
"$dest/ffmpeg" -version | head -1
