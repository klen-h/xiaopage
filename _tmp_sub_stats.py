# -*- coding: utf-8 -*-
"""统计旧口径（2026-04~08）老视频的字幕存档覆盖率，判断 397 条是否值得重跑。"""
import io
import json
import os
from collections import Counter

CUR = "2026-11-07.1+2026-11-07"

d = json.load(io.open("public/data/videos.json", encoding="utf-8"))
old = [x for x in d if x.get("schema_version") != CUR]

print("总条数 =", len(d))
print("旧口径 =", len(old))
print("按年月:", Counter((x.get("date") or "")[:7] for x in old).most_common())

tdir = "public/data/transcripts"
have = set()
if os.path.isdir(tdir):
    have = {os.path.splitext(f)[0] for f in os.listdir(tdir)
            if f.endswith(".txt")}
print("\ntranscripts 目录存档数 =", len(have))

hit = [x for x in old if x.get("bvid") in have]
miss = [x for x in old if x.get("bvid") not in have]
print(f"旧口径中【已有转录】= {len(hit)} / {len(old)} "
      f"（{len(hit) / max(1, len(old)) * 100:.0f}%）")
print(f"旧口径中【无转录】  = {len(miss)}（需 whisper，慢）")

if hit:
    print("\n有转录的前 5 条（可直接 --reanalyze）：")
    for x in hit[:5]:
        txt = os.path.join(tdir, x["bvid"] + ".txt")
        size = os.path.getsize(txt) if os.path.exists(txt) else 0
        print(f"  {x['bvid']} {str(x.get('date'))[:10]} {str(x.get('title'))[:26]} "
              f"({size} bytes)")

if miss:
    print("\n无转录的前 5 条：")
    for x in miss[:5]:
        print(f"  {x['bvid']} {str(x.get('date'))[:10]} {str(x.get('title'))[:26]}")
