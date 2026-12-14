#!/usr/bin/env bash
# Cuts the home area out of the newest Protomaps daily build into $1.
set -euo pipefail
out="$1"
tmp="$(mktemp -d)"
ver=1.31.2
curl -sSfL -o "$tmp/pm.tgz" "https://github.com/protomaps/go-pmtiles/releases/download/v${ver}/go-pmtiles_${ver}_Linux_x86_64.tar.gz"
echo "3ed7dbf4ec2e6dfe5e25b6f70d1ffc932729f93c86db353bf514dd71010a312f  $tmp/pm.tgz" | sha256sum -c -
tar -xzf "$tmp/pm.tgz" -C "$tmp" pmtiles
read -r builds bbox maxzoom < <(node -e '
  const { map } = require("./config.json"), h = map.home, lat = h.radiusMiles * 1609.344 / 111195;
  const lng = lat / Math.cos(h.lat * Math.PI / 180);
  console.log(map.protomapsBuilds, [h.lng - lng, h.lat - lat, h.lng + lng, h.lat + lat].map((v) => v.toFixed(4)).join(","), h.maxzoom);
')
for back in $(seq 1 10); do
  url="$builds/$(date -u -d "-$back day" +%Y%m%d).pmtiles"
  if curl -sf -r 0-10 -o /dev/null "$url"; then
    "$tmp/pmtiles" extract "$url" "$tmp/home.pmtiles" --bbox="$bbox" --maxzoom="$maxzoom"
    size=$(stat -c %s "$tmp/home.pmtiles")
    # GitHub Pages sites are limited to 1 GB.
    if [ "$size" -gt 500000000 ]; then echo "Map is $size bytes, too big. Lower radiusMiles or maxzoom."; exit 1; fi
    mkdir -p "$(dirname "$out")"
    mv "$tmp/home.pmtiles" "$out"
    echo "Built $out ($size bytes) from $url"
    exit 0
  fi
done
echo "No recent Protomaps build found."
exit 1
