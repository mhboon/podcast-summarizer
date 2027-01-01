#!/usr/bin/env bash
# Builds two small ffmpegs (x86_64 Linux, static) from the same source. Takes a minute or two.
#   layers/ffmpeg/bin/          for the audio Lambda: audio only, because it reads files made by strangers
#   layers/ffmpeg-picture/bin/  for the garden photos: one H.264 picture from the person's own camera to JPEG
# They are separate so that the audio Lambda never carries a video decoder.
#
# Only what the app uses is compiled in: no network, no playlist formats (HLS, DASH), no other decoders.
# Code that is not there cannot be reached by a hostile file. What is enabled here and the whitelists in
# lambda/audio/ffmpeg.ts and lambda/nest/picture.ts belong together. How to update: layers/ffmpeg/README.md.
#
# Needs a C compiler, make, curl and xz; GitHub's Ubuntu runner has them.
set -euo pipefail

FFMPEG_VERSION="9.1"
FFMPEG_SHA256="1a4d394ae63d190a526cd052eb4415c156b5c5e2df37efab41a7de0b8fde2433"
# The MP3 encoder. Ubuntu's own static library cannot be used: it needs libmpg123, which Ubuntu has no static version of.
LAME_VERSION="4.1"
LAME_SHA256="9e429838b6f7d222c1c8b13aba22adf51a3dbb5e85ef835a1a9dc3d17967bb11"

layers="$(cd "$(dirname "$0")/.." && pwd)/layers"
work="$(mktemp -d)"
echo "build-ffmpeg: building in $work (left there, with the logs)" >&2

# unpack <name> <sha256> <url>. Both sites keep old releases, so a pinned URL stays valid after a new release.
# SOURCES is for trying this script with archives you already have; the checksum is still checked.
unpack() {
  local file="$work/${3##*/}"
  if [ -n "${SOURCES:-}" ]; then cp "$SOURCES/${3##*/}" "$file"; else curl -fsSL --retry 5 --retry-all-errors -o "$file" "$3"; fi
  echo "$2  $file" | sha256sum -c - >&2
  mkdir "$work/$1"
  tar -xf "$file" -C "$work/$1" --strip-components=1 --no-same-owner
}
# logged <name> <command...>: quiet when it works, the end of the log when it does not.
logged() {
  local log="$work/$1.log"
  shift
  "$@" > "$log" 2>&1 || { tail -n 40 "$log" >&2; exit 1; }
}

unpack lame "$LAME_SHA256" "https://downloads.sourceforge.net/project/lame/lame/$LAME_VERSION/lame-$LAME_VERSION.tar.gz"
cd "$work/lame"
logged lame-configure ./configure --prefix="$work/lib" --disable-shared --enable-static --with-pic --disable-decoder --disable-frontend
logged lame-make make -j"$(nproc)"
logged lame-install make install

unpack ffmpeg "$FFMPEG_SHA256" "https://ffmpeg.org/releases/ffmpeg-$FFMPEG_VERSION.tar.xz"
cp -r "$work/ffmpeg" "$work/ffmpeg-picture" # before anything is configured in it
cd "$work/ffmpeg"
# A fixed path, because ffmpeg stores its build options in the program: the same source then gives the same
# file, and the daily deploy only makes a new layer when something really changed.
ln -s "$work/lib" lame
common=(
  --disable-everything --disable-autodetect --disable-network --disable-doc --disable-debug
  --disable-programs --enable-ffmpeg
  --disable-x86asm # plain C is fast enough here and needs no assembler
  # static, so it does not depend on the libraries of the Lambda runtime; position independent, read-only tables
  --enable-pic --extra-cflags=-fPIE --extra-ldexeflags=-static-pie --extra-ldflags=-Wl,-z,relro,-z,now
)
audio=(
  --enable-libmp3lame --extra-cflags=-Ilame/include --extra-ldflags=-Llame/lib
  --enable-protocol=file
  # what an episode can be (lambda/shared/media.ts), and concat to join our own parts
  --enable-demuxer=mp3,mov,wav,flac,ogg,amr,matroska,concat
  --enable-decoder=mp3float,aac,flac,opus,vorbis,amrnb,amrwb,pcm_u8,pcm_s16le,pcm_s24le,pcm_s32le,pcm_f32le,pcm_alaw,pcm_mulaw
  --enable-parser=mpegaudio,aac,flac,opus,vorbis,amr
  # what the app writes: MP3, and nothing at all (null, to measure a length)
  --enable-encoder=libmp3lame,pcm_s16le --enable-muxer=mp3,null
  # fades and resampling; lavfi with anullsrc makes the silence between parts
  --enable-filter=afade,aresample,aformat,anull,atrim,anullsrc --enable-indev=lavfi
)
picture=(
  --enable-protocol=file,pipe # pipe: the measurements go to standard output
  --enable-demuxer=h264 --enable-parser=h264 --enable-decoder=h264
  --enable-encoder=mjpeg,wrapped_avframe --enable-muxer=image2,null
  --enable-filter=scale,format,null,trim,signalstats,metadata
)
logged ffmpeg-configure ./configure "${common[@]}" "${audio[@]}"
logged ffmpeg-make make -j"$(nproc)" ffmpeg

cd "$work/ffmpeg-picture"
logged picture-configure ./configure "${common[@]}" "${picture[@]}"
logged picture-make make -j"$(nproc)" ffmpeg

for name in ffmpeg ffmpeg-picture; do
  mkdir -p "$layers/$name/bin"
  install -m 0755 "$work/$name/ffmpeg" "$layers/$name/bin/ffmpeg"
  "$layers/$name/bin/ffmpeg" -version | head -n 1
done
