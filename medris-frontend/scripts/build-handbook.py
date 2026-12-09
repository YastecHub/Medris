#!/usr/bin/env python3
"""Builds the protected online book from the handbook PDF (needs: pip install pymupdf pillow numpy cryptography).

    python3 medris-frontend/scripts/build-handbook.py <handbook.pdf>

Writes into medris-frontend/public/handbook/:
  index.html      the reader (from handbook-template.html, with the page map and the links filled in)
  b/<name>.bin    every page, light and dark, encrypted (AES-256-GCM) under random file names
  og.jpg          the 1200x630 picture shown when the link is pasted into WhatsApp, Instagram, Telegram...
The PDF itself is never copied into the site. A new key is made on every run, so run it again for every new edition.
"""
import io, os, sys, json, secrets, shutil, warnings
warnings.filterwarnings("ignore")
import pymupdf, numpy as np
from PIL import Image, ImageFilter, ImageDraw
from cryptography.hazmat.primitives.ciphers.aead import AESGCM

SRC = sys.argv[1]
HERE = os.path.dirname(os.path.abspath(__file__))
OUT = os.path.join(HERE, "..", "public", "handbook")
BIN = os.path.join(OUT, "b")
Z = 1.8

def render(page):
    pm = page.get_pixmap(matrix=pymupdf.Matrix(Z, Z), alpha=False)
    return Image.open(io.BytesIO(pm.tobytes("png"))).convert("RGB")

def dark(base):
    hsv = np.asarray(base.convert("HSV"), dtype=np.float32)
    h, s, v = hsv[..., 0], hsv[..., 1] / 255, hsv[..., 2] / 255
    nonpaper = ~((v > 0.93) & (s < 0.1))
    m = Image.fromarray((nonpaper * 255).astype(np.uint8))
    sm = m.resize((m.width // 4, m.height // 4), Image.BILINEAR).point(lambda x: 255 if x > 128 else 0)
    sm = sm.filter(ImageFilter.MinFilter(9)).filter(ImageFilter.MaxFilter(9))
    pad = Image.new("L", (sm.width + 2, sm.height + 2), 0); pad.paste(sm, (1, 1))
    ImageDraw.floodfill(pad, (0, 0), 128)
    arr = np.asarray(pad)[1:-1, 1:-1]
    sm = Image.fromarray(np.where(arr == 128, 0, 255).astype(np.uint8))
    card = np.asarray(sm.resize(m.size, Image.BILINEAR), dtype=np.float32) / 255
    w = (np.clip(1 - card, 0, 1) > 0.5).astype(np.float32)
    inv = 0.07 + 0.88 * (1 - v)
    v2 = inv * w + v * (1 - w)
    s2 = np.clip(s * (0.55 * w + 1 * (1 - w)), 0, 1)
    out = np.stack([h, s2 * 255, v2 * 255], -1).astype(np.uint8)
    return Image.fromarray(out, "HSV").convert("RGB")

def webp_bytes(im):
    b = io.BytesIO(); im.save(b, "WEBP", quality=82, method=6); return b.getvalue()

def main():
    shutil.rmtree(BIN, ignore_errors=True); os.makedirs(BIN)
    for old in ("p", "links.json"):
        pth = os.path.join(OUT, old)
        if os.path.isdir(pth): shutil.rmtree(pth)
        elif os.path.exists(pth): os.remove(pth)
    key = secrets.token_bytes(32); aes = AESGCM(key)
    doc = pymupdf.open(SRC); pages = {}; links = {}
    def seal(data):
        name = secrets.token_hex(10)
        nonce = secrets.token_bytes(12)
        open(os.path.join(BIN, name + ".bin"), "wb").write(nonce + aes.encrypt(nonce, data, None))
        return name
    for i, page in enumerate(doc):
        n = i + 1
        orig = render(page)
        light = seal(webp_bytes(orig))
        if n == 1:
            pages[n] = [light, light]
            Image.open(io.BytesIO(webp_bytes(orig))).save(os.path.join(HERE, "_cover.png"))
            cover = orig
        else:
            infos = page.get_image_info()
            if infos:
                d2 = pymupdf.open(SRC); p2 = d2[i]
                for inf in infos: p2.add_redact_annot(pymupdf.Rect(inf["bbox"]))
                p2.apply_redactions(images=1, graphics=0, text=1)
                base = render(p2); d2.close()
            else:
                base = orig
            d = dark(base)
            if infos:
                a = np.asarray(orig, dtype=np.int16); b = np.asarray(base, dtype=np.int16)
                m = np.abs(a - b).max(-1) > 14
                box = np.zeros(m.shape, bool)
                for inf in infos:
                    x0, y0, x1, y1 = [int(c * Z) for c in inf["bbox"]]
                    box[max(y0, 0):y1 + 1, max(x0, 0):x1 + 1] = True
                m &= box
                for inf in infos:
                    x0, y0, x1, y1 = [int(c * Z) for c in inf["bbox"]]
                    x0, y0 = max(x0, 0), max(y0, 0)
                    crop = Image.fromarray((m[y0:y1 + 1, x0:x1 + 1] * 255).astype(np.uint8)).filter(ImageFilter.MaxFilter(5)).filter(ImageFilter.MinFilter(5))
                    pad = Image.new("L", (crop.width + 2, crop.height + 2), 0); pad.paste(crop, (1, 1))
                    ImageDraw.floodfill(pad, (0, 0), 128)
                    m[y0:y1 + 1, x0:x1 + 1] |= np.asarray(pad)[1:-1, 1:-1] != 128
                da = np.asarray(d).copy(); da[m] = np.asarray(orig)[m]
                d = Image.fromarray(da)
            pages[n] = [light, seal(webp_bytes(d))]
        W, H = page.rect.width, page.rect.height; L = []
        for l in page.get_links():
            r = l["from"]; box = [round(r.x0 / W * 100, 2), round(r.y0 / H * 100, 2), round((r.x1 - r.x0) / W * 100, 2), round((r.y1 - r.y0) / H * 100, 2)]
            if l["kind"] == 1: L.append(box + [l["page"] + 1])
            elif l["kind"] == 2: L.append(box + [l["uri"]])
        if L: links[n] = L
    os.remove(os.path.join(HERE, "_cover.png"))
    # share picture: the cover (the blue page with the author's photo) on a matching blue canvas
    px = cover.getpixel((6, cover.height // 2)); canvas = Image.new("RGB", (1200, 630), px)
    c = cover.resize((int(cover.width * 630 / cover.height), 630), Image.LANCZOS); canvas.paste(c, ((1200 - c.width) // 2, 0))
    canvas.save(os.path.join(OUT, "og.jpg"), "JPEG", quality=86, optimize=True)
    mask = list(secrets.token_bytes(7))
    masked = [b ^ mask[i % len(mask)] for i, b in enumerate(key)]
    html = open(os.path.join(HERE, "handbook-template.html"), encoding="utf-8").read()
    for token, value in (("/*N*/0", str(len(doc))), ("/*PAGES*/{}", json.dumps(pages, separators=(",", ":"))),
                         ("/*LINKS*/{}", json.dumps(links, separators=(",", ":"))), ("/*KEY*/[]", json.dumps(masked)), ("/*MASK*/[]", json.dumps(mask))):
        assert token in html, token
        html = html.replace(token, value)
    open(os.path.join(OUT, "index.html"), "w", encoding="utf-8").write(html)
    print("pages", len(doc), "files", len(os.listdir(BIN)))

main()
