import os
import subprocess
import sys
import tempfile

import numpy as np
from PIL import Image, ImageFilter


def waves(x, y, seed, scale, n=46, amp=1.0):
    r = np.random.default_rng(seed)
    h = np.zeros_like(x); dx = np.zeros_like(x); dy = np.zeros_like(x)
    main = r.uniform(0, 2*np.pi)
    for i in range(n):
        k = scale * (0.55 * 1.085 ** i)
        th = main + r.normal(0, 1.15)
        p = r.uniform(0, 2*np.pi)
        a = amp * 0.052 / k ** 1.28
        kx, ky = k*np.cos(th), k*np.sin(th)
        ph = kx*x + ky*y + p
        s = np.sin(ph); c = np.cos(ph)
        h += a*s; dx += a*kx*c; dy += a*ky*c
    return h, dx, dy


def refract(ix, iy, iz, nx, ny, nz, eta):
    cosi = -(ix*nx + iy*ny + iz*nz)
    k = 1 - eta*eta*(1 - cosi*cosi)
    t = eta*cosi - np.sqrt(np.maximum(k, 0))
    return eta*ix + t*nx, eta*iy + t*ny, eta*iz + t*nz


def render(W, H, out, seed=3, units=9.0, depth=1.25, scale=1.0, amp=1.0, tint=((0.60,0.93,0.97),(0.02,0.46,0.78)), tile=0.62, grout=0.07, sun=(-0.34,-0.22,-1.0), glow=None, glint=0.9, base=0.22, q=92, tilt=0.0):
    asp = H / W
    pad = 1.6
    gw, gh = 5200, int(5200*(units*asp+2*pad)/(units+2*pad))
    gx, gy = np.meshgrid(np.linspace(-pad, units+pad, gw, dtype=np.float32), np.linspace(-pad, units*asp+pad, gh, dtype=np.float32))
    jr = np.random.default_rng(1)
    gx = gx + jr.uniform(-.5,.5,gx.shape).astype(np.float32)*(units+2*pad)/gw; gy = gy + jr.uniform(-.5,.5,gy.shape).astype(np.float32)*(units+2*pad)/gw
    _, dx, dy = waves(gx, gy, seed, scale, amp=amp)
    nz = 1/np.sqrt(1+dx*dx+dy*dy); nx, ny = -dx*nz, -dy*nz
    s = np.array(sun); s = s/np.linalg.norm(s)
    tx, ty, tz = refract(s[0], s[1], s[2], nx, ny, nz, 1/1.333)
    fx = gx + tx/(-tz)*depth; fy = gy + ty/(-tz)*depth
    cw, ch = 2200, int(2200*(units*asp+2*pad)/(units+2*pad))
    ix = ((fx+pad)/(units+2*pad)*cw).astype(np.int32); iy = ((fy+pad)/(units*asp+2*pad)*ch).astype(np.int32)
    m = (ix>=0)&(ix<cw)&(iy>=0)&(iy<ch)
    ca = np.bincount((iy[m]*cw+ix[m]).ravel(), minlength=cw*ch).reshape(ch, cw).astype(np.float32)
    ca /= ca.mean()
    cim = Image.fromarray(np.clip(ca*40,0,255).astype(np.uint8)).filter(ImageFilter.GaussianBlur(1.5))
    soft = Image.fromarray(np.clip(ca*40,0,255).astype(np.uint8)).filter(ImageFilter.GaussianBlur(9))
    ca = np.asarray(cim, np.float32)/40*0.82 + np.asarray(soft, np.float32)/40*0.18
    px, py = np.meshgrid(np.linspace(0, units, W, dtype=np.float32), np.linspace(0, units*asp, H, dtype=np.float32))
    _, dx, dy = waves(px, py, seed, scale, amp=amp)
    nz = 1/np.sqrt(1+dx*dx+dy*dy); nx, ny = -dx*nz, -dy*nz
    v = (0.0, tilt, -1.0); l = np.sqrt(1+tilt*tilt)
    vx, vy, vz = 0.0, tilt/l, -1/l
    rx, ry, rz = refract(np.float32(vx), np.float32(vy), np.float32(vz), nx, ny, nz, 1/1.333)
    bx = px + rx/(-rz)*depth; by = py + ry/(-rz)*depth
    def samp(a, x, y):
        u = np.clip((x+pad)/(units+2*pad)*cw-0.5, 0, cw-2); w = np.clip((y+pad)/(units*asp+2*pad)*ch-0.5, 0, ch-2)
        i = u.astype(int); j = w.astype(int); fu = u-i; fw = w-j
        return (a[j,i]*(1-fu)+a[j,i+1]*fu)*(1-fw)+(a[j+1,i]*(1-fu)+a[j+1,i+1]*fu)*fw
    c = samp(ca, bx, by)
    g = np.minimum(np.abs((bx/tile)%1-0.5), np.abs((by/tile)%1-0.5))
    edge = np.clip((0.5-np.maximum(np.abs((bx/tile)%1-0.5), np.abs((by/tile)%1-0.5)))/grout, 0, 1)
    edge = edge*edge*(3-2*edge)
    ti = np.floor(bx/tile).astype(int); tj = np.floor(by/tile).astype(int)
    rnd = ((np.sin(ti*127.1+tj*311.7)*43758.5453)%1).astype(np.float32)
    alb = (0.80+0.10*rnd)*(0.80+0.20*edge)
    light = base + 0.66*np.power(np.clip(c,0,7),0.95)
    lo = np.array(tint[1]); hi = np.array(tint[0])
    lum = np.clip(alb*light*0.74, 0, 3)
    t = np.clip(lum, 0, 1)[...,None]
    col = lo*(1-t) + hi*t
    col += np.clip(lum-0.92, 0, 2)[...,None]*np.array([0.42,0.34,0.26])
    cosv = np.clip(-(vx*nx+vy*ny+vz*nz),0,1)
    F = 0.02+0.98*(1-cosv)**5
    refl_x, refl_y, refl_z = vx+2*cosv*nx, vy+2*cosv*ny, vz+2*cosv*nz
    d = np.clip(-(refl_x*s[0]+refl_y*s[1]+refl_z*s[2]),0,1)
    spec = np.clip(np.power(d, 2600)*glint,0,1.0) + np.power(d, 60)*0.07
    col = col*(1-F[...,None]) + F[...,None]*np.array([0.86,0.95,1.0]) + spec[...,None]
    if glow is not None:
        (gx0,gy0,gr,gc,ga) = glow
        dd = np.sqrt((px/units-gx0)**2+((py/(units*asp))-gy0)**2)/gr
        w = (np.exp(-dd*dd)*ga)[...,None]
        col = col*(1-w) + (col*0.35+np.array(gc)*(0.55+0.45*t))*w
    img = Image.fromarray((np.clip(col,0,1)**(1/1.04)*255).astype(np.uint8))
    img.save(out, quality=q)


SCENES = {
    "pool": dict(W=2400, H=1560, seed=11, units=6.6, scale=0.78, amp=1.25, depth=1.5, tint=((0.50, 0.95, 0.98), (0.0, 0.33, 0.72)), glint=0.35),
    "lagoon": dict(W=1200, H=1200, seed=5, units=4.4, scale=0.9, amp=1.2, depth=1.2, tint=((0.62, 1.0, 0.90), (0.0, 0.50, 0.55)), glint=0.4),
    "deep": dict(W=1200, H=1200, seed=21, units=4.4, scale=0.9, amp=1.2, depth=1.6, tint=((0.42, 0.72, 1.0), (0.02, 0.13, 0.50)), base=0.16, glint=0.3),
    "sunset": dict(W=1200, H=1200, seed=8, units=4.4, scale=0.9, amp=1.3, depth=1.3, tint=((1.0, 0.83, 0.58), (0.86, 0.26, 0.36)), base=0.24, glint=0.4),
    "gold": dict(W=1200, H=1200, seed=33, units=4.4, scale=0.88, amp=1.25, depth=1.3, tint=((1.0, 0.97, 0.72), (0.91, 0.50, 0.12)), base=0.26, glint=0.35),
    "night": dict(W=1200, H=1200, seed=14, units=4.4, scale=0.9, amp=1.25, depth=1.5, tint=((0.35, 0.92, 0.98), (0.01, 0.10, 0.26)), base=0.06, glow=(0.82, 0.9, 0.75, (0.25, 0.95, 0.92), 0.55), glint=0.2),
}

if __name__ == "__main__":
    out = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "public", "media")
    for name in sys.argv[1:] or SCENES:
        scene = dict(SCENES[name])
        with tempfile.TemporaryDirectory() as tmp:
            png = os.path.join(tmp, "a.png")
            render(scene.pop("W"), scene.pop("H"), png, **scene)
            subprocess.run(["cwebp", "-quiet", "-q", "78", png, "-o", os.path.join(out, f"{name}.webp")], check=True)
            small = "1200" if name == "pool" else "640"
            subprocess.run(["cwebp", "-quiet", "-q", "76", "-resize", small, "0", png, "-o", os.path.join(out, f"{name}-small.webp")], check=True)
