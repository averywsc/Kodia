# Kodia

Zero-backend, on-device physics-based **35mm**, **Super 8**, and **1970s Vidicon** analog camera, motion-picture, and darkroom workstation built in zero-build ES modules + **WebGL2 (`RGBA16F`)** + **WebAudio** + **OPFS / IndexedDB**.

## Run Locally

ES modules and `getUserMedia` require `http://localhost` or `https://`:

```powershell
cd C:\Users\Avery\Documents\GitHub\Kodia
python -m http.server 8080      # or: npx serve -l 8080
# open http://localhost:8080
```

Zero build step, zero npm packages, zero login, 100% on-device offline persistence.

## Highlights

- **Zero Static Overlays or Canned LUTs:** Every optical, photochemical, and vacuum-tube effect runs mathematically in floating-point (`RGBA16F`) linear-light GPU shaders with a 5-level Dual-Kawase blur pyramid.
- **35mm Still & Darkroom:** 7 physical stocks (*Liminal 640T*, *Impossible 640T +1*, *Technoir B&W*, *Portrait 400*, *Sunlit Gold 200*, *Velvet Chrome 50*, *Aerochrome IR*), remjet-free red-orange halation before density inversion, mm-scaled silver-halide grain, quartz LED date stamp, procedural hinge light leaks, Pro-Mist bloom, radial chromatic fringe, 3:2 / 1:1 / 4:3 / 2.39:1 formats, 36-exp roll counter, and Live Negative Viewfinder.
- **Super 8 Cartridge:** 4 stocks (*Reverie 100D*, *Halide 200T*, *Triax 7266 B&W*, *Kodachrome 40*), 4:3 / Full Overscan (sprocket) / 3-frame Vertical Film Strip gates, damped-spring claw weave, 1.5% rotary shutter flicker, 16/18 fps cadence, 15-frame hand-scratched leader (frame 0 only + live preview), 0.25× quarter-speed slow-mo with resampled audio + spring-wound motor hum, 50ft (`02:30`) multi-clip cartridges, and Deferred Post-Process mode.
- **1970s–80s Vidicon Tube:** Ping-pong `RGBA16F` photoconductive target lag ($C_t = \max(I_t, C_{t-1} e^{-\Delta t / \tau(L)})$) with glowing comet tails, magenta-purple overload burn streaks (4–8s decay), horizontal bandwidth roll-off, chroma phase lag, analog AGC pumping, Indoor `3200K` / Outdoor `5600K` white balance, and *Brand New / Aged / Anime* tube aging states.
- **Signal Matrix:** Chain Vidicon, Super 8, and 35mm modules in any order inside the same GPU render graph.
- **Darkroom, Light Table & Grain Microscope:** Asynchronous developing queue with Fast Develop bypass, 12/14/16-bit DNG RAW decoder, live RGB histogram, composition grids, self-timer, saved custom film recipes, full-frame Raw|Kodia compare, 400% Split-Screen Grain Microscope Loupe, and non-destructive full-res Re-Develop.
