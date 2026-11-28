"""Builds the 112Heli Instagram reel (1080×1920, 30 fps, no sound) and its cover.

Scenes: opening, four app screens (from tools/appstore/template.html) and a closing frame. Each scene is one still
with a slow zoom, a short dip from and to the brand blue, encoded to its own file; the files are joined without
re-encoding. Run from the repo root: python3 social/reel/build.py OUTDIR
"""
import json, os, subprocess, sys, urllib.parse
from pathlib import Path
from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[2]
OUT = Path(sys.argv[1] if len(sys.argv) > 1 else "/tmp/reel")
OUT.mkdir(parents=True, exist_ok=True)
BLUE = "0x2747e8"
APP = dict(kind="iphone", W=1080, H=1920, dw=0.66, top=190, hs=88)
SCENES = [
    ("01_hook", ("extra", "hookbg"), 3.6),
    ("02_kaart", ("app", dict(APP, screen="kaart_kaart", title="Waar vliegt de <b>Lifeliner</b> nu?", sub="Route, hoogte en snelheid, live")), 3.2),
    ("03_melding", ("app", dict(APP, screen="toegangsscherm", title="Een melding als hij <b>opstijgt</b>", sub="Ook boven je eigen wijk")), 3.2),
    ("04_toestellen", ("app", dict(APP, screen="toestellen", title="Alles wat <b>vliegt</b>", sub="Lifeliner, Zulu, Kustwacht en Defensie")), 3.2),
    ("05_max", ("app", dict(APP, screen="max", title="En de jet van <b>Max</b>", sub="Gewoon tussen de hulpdiensten")), 3.0),
    ("06_outro", ("extra", "outro"), 3.4),
]

def still(page, src, path):
    kind, arg = src
    if kind == "extra":
        url = (ROOT / "social/reel/extra.html").as_uri() + "#" + arg
    else:
        url = (ROOT / "tools/appstore/template.html").as_uri() + "#" + urllib.parse.quote(json.dumps(arg))
    page.goto("about:blank"); page.goto(url)
    page.wait_for_load_state("networkidle"); page.evaluate("document.fonts.ready"); page.wait_for_timeout(300)
    page.screenshot(path=str(path))

with sync_playwright() as p:
    b = p.chromium.launch(executable_path=os.environ.get("CHROME", "/usr/bin/google-chrome"), args=["--allow-file-access-from-files"])
    page = b.new_page(viewport={"width": 1080, "height": 1920})
    for name, src, _ in SCENES:
        still(page, src, OUT / f"{name}.png")
    still(page, ("extra", "cover"), OUT / "cover-1080x1920.png")
    b.close()

# Helicopters that fly through a scene: (scene, image, width, y, seconds to cross, start delay, right-to-left)
IMG = ROOT / "website/web/assets/img"
FLYERS = {
    "01_hook": [("heli_lifeliner_ec135", 700, 1020, 3.0, 0.0, 0), ("heli_politie_ec135", 440, 1290, 2.6, 0.5, 1),
                ("lucht_apache", 600, 1440, 2.9, 0.2, 0), ("lucht_chinook", 620, 1640, 3.4, 0.9, 1)],
    "06_outro": [("lucht_apache", 460, 1500, 3.0, 0.1, 1), ("heli_lifeliner_ec135", 480, 1660, 3.2, 0.6, 0)],
}

def flyer_png(img, w, flip):
    from PIL import Image
    im = Image.open(IMG / f"{img}.webp").convert("RGBA")
    im = im.resize((w, round(im.height * w / im.width)), Image.LANCZOS)
    if flip:
        im = im.transpose(Image.FLIP_LEFT_RIGHT)
    path = OUT / f"fly_{img}_{w}_{flip}.png"
    im.save(path)
    return path

files = []
for name, _, dur in SCENES:
    n = round(dur * 30)
    tmp, final = OUT / f"{name}.tmp.mp4", OUT / f"{name}.mp4"
    vf = (f"scale=2160:3840,zoompan=z='1+0.045*on/{n}':x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':d={n}:s=1080x1920:fps=30,"
          f"fade=t=in:st=0:d=0.25:color={BLUE},fade=t=out:st={dur - 0.25}:d=0.25:color={BLUE},format=yuv420p")
    inputs, graph = ["-i", str(OUT / f"{name}.png")], None
    if name in FLYERS:
        # the background with its slow zoom, then each helicopter crossing the frame with a light bob
        chains, last = [f"[0:v]{vf.rsplit(',fade=t=in', 1)[0]}[b0]"], "b0"
        for i, (img, w, y, cross, delay, rtl) in enumerate(FLYERS[name], 1):
            inputs += ["-loop", "1", "-framerate", "30", "-i", str(flyer_png(img, w, rtl))]
            p = f"(t-{delay})/{cross}"
            x = f"W-(W+w)*{p}" if rtl else f"-w+(W+w)*{p}"
            chains.append(f"[{last}][{i}:v]overlay=x='{x}':y='{y}+14*sin(t*5+{i})':enable='gte(t,{delay})':shortest=0[b{i}]")
            last = f"b{i}"
        chains.append(f"[{last}]fade=t=in:st=0:d=0.25:color={BLUE},fade=t=out:st={dur - 0.25}:d=0.25:color={BLUE},format=yuv420p[v]")
        graph = ";".join(chains)
    cmd = ["ffmpeg", "-y", "-loglevel", "error", *inputs]
    cmd += ["-filter_complex", graph, "-map", "[v]"] if graph else ["-vf", vf]
    subprocess.run(cmd + ["-frames:v", str(n), "-c:v", "libx264", "-crf", "18", "-preset", "veryfast", "-pix_fmt", "yuv420p",
                          "-r", "30", str(tmp)], check=True)
    tmp.rename(final); files.append(final)

(OUT / "list.txt").write_text("".join(f"file '{f.name}'\n" for f in files))
subprocess.run(["ffmpeg", "-y", "-loglevel", "error", "-f", "concat", "-safe", "0", "-i", str(OUT / "list.txt"), "-c", "copy",
                "-movflags", "+faststart", str(OUT / "reel-1080x1920.mp4")], check=True)
print(OUT / "reel-1080x1920.mp4")
