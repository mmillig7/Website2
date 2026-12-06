const view = document.querySelector("#curtain");
const viewCtx = view.getContext("2d", { alpha: false });
const video = document.querySelector("#camera");
const cameraButton = document.querySelector("#camera-button");
const exportButton = document.querySelector("#export-button");
const statusLine = document.querySelector("#status");
const panel = document.querySelector(".panel");

const mask = document.createElement("canvas");
const maskCtx = mask.getContext("2d");
const cameraFrame = document.createElement("canvas");
const cameraCtx = cameraFrame.getContext("2d", { alpha: false });
const strandSprite = document.createElement("canvas");
const strandSpriteCtx = strandSprite.getContext("2d");
const motion = document.createElement("canvas");
motion.width = 48;
motion.height = 36;
const motionCtx = motion.getContext("2d", { willReadFrequently: true });

const strandImage = new Image();
strandImage.src = "strand.png";

const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");

let strands = [];
let backStrands = [];
let layoutWidth = 0;
let bakedHeight = 0;
let pixelRatio = 1;
let viewX = 0;
let viewY = 0;
let targetX = 0;
let targetY = 0;
let cameraOn = false;
let stream = null;
let previousMotion = null;
let frameCount = 0;
let running = false;
let windClock = 0;
let lastFrame = 0;
let windVector = { x: 0.2, y: 0.85, strength: 6 };
let panelX = "";
let panelY = "";

const strandBleed = 96;

function setStatus(message) {
  statusLine.textContent = message;
}

function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

function bufferRatio(width) {
  const cap = Math.min(window.devicePixelRatio || 1, 1);
  return Math.min(cap, 1400 / width);
}

function resizeCanvas(canvas, ctx, width, height, dpr) {
  const bufferWidth = Math.max(1, Math.round(width * dpr));
  const bufferHeight = Math.max(1, Math.round(height * dpr));
  if (canvas.width !== bufferWidth || canvas.height !== bufferHeight) {
    canvas.width = bufferWidth;
    canvas.height = bufferHeight;
  }
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
}

function bakeStrand(height) {
  const spriteHeight = Math.max(1, Math.round(height));
  if (bakedHeight === spriteHeight) return;
  const spriteWidth = 72;
  strandSprite.width = spriteWidth;
  strandSprite.height = spriteHeight;
  strandSpriteCtx.setTransform(1, 0, 0, 1, 0, 0);
  strandSpriteCtx.clearRect(0, 0, spriteWidth, spriteHeight);
  strandSpriteCtx.filter = "grayscale(1) brightness(1.85) contrast(1.18)";
  strandSpriteCtx.drawImage(strandImage, 0, 0, spriteWidth, spriteHeight);
  strandSpriteCtx.filter = "none";
  bakedHeight = spriteHeight;
}

function buildStrands(width) {
  const count = Math.max(1, Math.round(width / 48));
  const step = width / count;
  const strandWidth = step * 0.52;
  strands = [];

  for (let index = 0; index < count; index += 1) {
    strands.push({
      x: index * step + (step - strandWidth) / 2,
      width: strandWidth,
      factor: ((index % 5) - 2) / 2,
    });
  }

  const backCount = Math.max(1, Math.round(width / 110));
  const backSpan = width + 200;
  const backStep = backSpan / backCount;
  const backWidth = backStep * 0.92;
  backStrands = [];

  for (let index = 0; index < backCount; index += 1) {
    backStrands.push({
      x: -100 + index * backStep,
      width: backWidth,
      factor: ((index % 3) - 1),
    });
  }

  layoutWidth = width;
}

function cameraLive() {
  return cameraOn && video.readyState >= 2 && video.videoWidth > 0;
}

function coverFit(sourceWidth, sourceHeight, destWidth, destHeight) {
  const scale = Math.max(destWidth / sourceWidth, destHeight / sourceHeight);
  const width = sourceWidth * scale;
  const height = sourceHeight * scale;
  return {
    x: (destWidth - width) / 2,
    y: (destHeight - height) / 2,
    width,
    height,
  };
}

function updateMotionTarget() {
  if (video.readyState < 2 || video.videoWidth === 0) return;

  motionCtx.drawImage(video, 0, 0, motion.width, motion.height);
  const current = motionCtx.getImageData(0, 0, motion.width, motion.height).data;
  const prior = previousMotion;
  previousMotion = current;
  if (!prior) return;

  let weightX = 0;
  let weightY = 0;
  let count = 0;

  for (let index = 0; index < motion.width * motion.height; index += 1) {
    const offset = index * 4;
    const luminance = current[offset] * 0.299 + current[offset + 1] * 0.587 + current[offset + 2] * 0.114;
    const previous = prior[offset] * 0.299 + prior[offset + 1] * 0.587 + prior[offset + 2] * 0.114;
    if (Math.abs(luminance - previous) < 60) continue;

    count += 1;
    weightX += index % motion.width;
    weightY += Math.floor(index / motion.width);
  }

  if (count < 8) return;

  const centroidX = weightX / count;
  const centroidY = weightY / count;
  targetX = clamp(1 - (centroidX / (motion.width - 1)) * 2, -1, 1);
  targetY = clamp((centroidY / (motion.height - 1)) * 2 - 1, -1, 1);
}

function blowVector(degrees, metersPerSecond) {
  const radians = (degrees * Math.PI) / 180;
  const speed = Math.max(0, Math.min(metersPerSecond, 16));
  return {
    x: -Math.sin(radians),
    y: Math.cos(radians),
    strength: 4 + speed * 0.85,
  };
}

function gustPass(x, delay = 0) {
  const width = Math.max(window.innerWidth, 1);
  const blow = clamp((windVector.strength - 4) / 0.85, 0, 16);
  const sweep = 4.2 - blow * 0.04;
  const quiet = 1.35;
  const cycle = sweep + quiet;
  let t = windClock / 60 - delay;
  t = ((t % cycle) + cycle) % cycle;
  if (t >= sweep) return 0;

  const direction = windVector.x < 0 ? -1 : 1;
  const progress = t / sweep;
  const margin = width * 0.32;
  const start = direction > 0 ? -margin : width + margin;
  const end = direction > 0 ? width + margin : -margin;
  const front = start + (end - start) * progress;
  const band = Math.max(140, width * 0.18);
  const d = (x - front) / band;
  return Math.exp(-d * d * 1.8);
}

function tinselFlutter(x, y, index, delay = 0) {
  if (reducedMotion.matches) return { x: 0, y: 0, lean: 0 };

  const hit = gustPass(x, delay);
  if (hit < 0.004) return { x: 0, y: 0, lean: 0 };

  const direction = windVector.x < 0 ? -1 : 1;
  const push = (3.2 + windVector.strength * 0.45) * hit;

  return {
    x: direction * push,
    y: 0,
    lean: direction * hit * (0.18 + windVector.strength * 0.012),
  };
}

async function readPlace() {
  try {
    const place = await fetch("https://get.geojs.io/v1/ip/geo.json").then((response) => response.json());
    const lat = Number(place.latitude);
    const lon = Number(place.longitude);
    if (Number.isFinite(lat) && Number.isFinite(lon)) return { lat, lon };
  } catch (error) {
    // The curtain keeps a resting breeze if the address cannot be placed.
  }
  return { lat: 40.71, lon: -74.01 };
}

async function loadWind() {
  try {
    const place = await readPlace();
    const url = `https://api.open-meteo.com/v1/forecast?latitude=${place.lat}&longitude=${place.lon}&current=wind_speed_10m,wind_direction_10m,wind_gusts_10m&wind_speed_unit=ms`;
    const response = await fetch(url);
    if (!response.ok) return;
    const data = await response.json();
    const current = data.current || {};
    const speed = Number(current.wind_gusts_10m || current.wind_speed_10m || 3);
    const direction = Number(current.wind_direction_10m || 0);
    if (!Number.isFinite(speed) || !Number.isFinite(direction)) return;
    windVector = blowVector(direction, speed);
  } catch (error) {
    // Keep the last breeze if the forecast cannot be reached.
  }
}

loadWind();
setInterval(loadWind, 10 * 60 * 1000);

function sceneSettled() {
  return reducedMotion.matches
    && !cameraOn
    && Math.abs(targetX - viewX) < 0.002
    && Math.abs(targetY - viewY) < 0.002;
}

function updateViewer() {
  frameCount += 1;
  const now = performance.now();
  if (lastFrame) {
    const dt = Math.min(0.05, (now - lastFrame) / 1000);
    if (!reducedMotion.matches) windClock += dt * 60;
  }
  lastFrame = now;

  if (cameraOn && frameCount % 3 === 0) updateMotionTarget();

  const ease = reducedMotion.matches ? 1 : 0.08;
  viewX += (targetX - viewX) * ease;
  viewY += (targetY - viewY) * ease;
}

function drawStrandSet(ctx, set, height, shiftX, shiftY, originY = 0, phaseY = height * 0.45, delay = 0) {
  const base = ctx.getTransform();
  for (let index = 0; index < set.length; index += 1) {
    const strand = set[index];
    const flutter = tinselFlutter(strand.x + strand.width * 0.5, phaseY, index, delay);
    const shear = flutter.lean * 0.05;
    const x = strand.x + shiftX * strand.factor + flutter.x;
    const y = originY + shiftY * strand.factor + flutter.y;
    ctx.setTransform(base);
    ctx.transform(1, 0, shear, 1, x, y);
    ctx.drawImage(strandSprite, 0, 0, strand.width, height);
  }
  ctx.setTransform(base);
}

function drawCamera(width, height) {
  cameraCtx.setTransform(pixelRatio, 0, 0, pixelRatio, 0, 0);
  cameraCtx.clearRect(0, 0, width, height);
  cameraCtx.save();
  cameraCtx.translate(width, 0);
  cameraCtx.scale(-1, 1);
  cameraCtx.filter = "grayscale(1) contrast(0.68) brightness(1.32)";
  const fitted = coverFit(video.videoWidth, video.videoHeight, width, height);
  cameraCtx.drawImage(video, fitted.x, fitted.y, fitted.width, fitted.height);
  cameraCtx.restore();
}

function paintSlices(height) {
  const scale = pixelRatio;
  maskCtx.globalCompositeOperation = "source-atop";
  maskCtx.globalAlpha = 0.82;

  for (let index = 0; index < strands.length; index += 1) {
    const strand = strands[index];
    const offsetX = viewX * 34 * strand.factor;
    const offsetY = viewY * 22 * strand.factor;
    const flutter = tinselFlutter(strand.x + strand.width * 0.5, height * 0.45, index);
    const shear = flutter.lean * 0.05;
    const drawHeight = height + strandBleed * 2;
    const originY = -strandBleed;
    maskCtx.setTransform(
      scale,
      0,
      shear * scale,
      scale,
      (strand.x + flutter.x) * scale,
      (originY + flutter.y) * scale
    );
    maskCtx.drawImage(
      cameraFrame,
      (strand.x + offsetX) * scale,
      (offsetY + originY) * scale,
      strand.width * scale,
      drawHeight * scale,
      0,
      0,
      strand.width,
      drawHeight
    );
  }

  maskCtx.setTransform(scale, 0, 0, scale, 0, 0);
  maskCtx.globalAlpha = 1;
  maskCtx.globalCompositeOperation = "source-over";
}

function paintGlint(width, height) {
  const strength = 0.16 + Math.abs(viewX) * 0.7;
  const centre = height * (0.5 + viewY * 0.28);
  const band = height * 0.22;
  const gradient = maskCtx.createLinearGradient(0, centre - band, 0, centre + band);
  gradient.addColorStop(0, "rgba(255, 255, 255, 0)");
  gradient.addColorStop(0.5, `rgba(255, 255, 255, ${strength})`);
  gradient.addColorStop(1, "rgba(255, 255, 255, 0)");
  maskCtx.globalCompositeOperation = "source-atop";
  maskCtx.fillStyle = gradient;
  maskCtx.fillRect(0, 0, width, height);
  maskCtx.globalCompositeOperation = "source-over";
}

function drawBackground(width, height) {
  viewCtx.setTransform(pixelRatio, 0, 0, pixelRatio, 0, 0);
  const originX = width * (0.5 - viewX * 0.22);
  const originY = height * (0.42 - viewY * 0.18);
  const background = viewCtx.createRadialGradient(
    originX,
    originY,
    Math.min(width, height) * 0.08,
    originX,
    originY,
    Math.max(width, height) * 0.75
  );
  background.addColorStop(0, "#5c6b7c");
  background.addColorStop(1, "#2a333e");
  viewCtx.fillStyle = background;
  viewCtx.fillRect(0, 0, width, height);

  if (!cameraLive()) {
    viewCtx.save();
    viewCtx.globalAlpha = 0.22;
    viewCtx.translate(-viewX * 52, -viewY * 34);
    drawStrandSet(viewCtx, backStrands, height + 180, viewX * -18, viewY * -16, -90, height * 0.45, 0.22);
    viewCtx.restore();
    return;
  }

  viewCtx.save();
  viewCtx.translate(width, 0);
  viewCtx.scale(-1, 1);
  viewCtx.filter = "grayscale(1) contrast(0.62) brightness(1.36)";
  const fitted = coverFit(video.videoWidth, video.videoHeight, width, height);
  const zoom = 1.35;
  const plateWidth = fitted.width * zoom;
  const plateHeight = fitted.height * zoom;
  viewCtx.drawImage(
    video,
    (width - plateWidth) / 2 + viewX * 40,
    (height - plateHeight) / 2 - viewY * 24,
    plateWidth,
    plateHeight
  );
  viewCtx.restore();
}

function placePanel() {
  const travel = reducedMotion.matches ? 6 : 12;
  const x = (-viewX * travel).toFixed(1);
  const y = (-viewY * travel * 0.75).toFixed(1);
  if (x === panelX && y === panelY) return;
  panelX = x;
  panelY = y;
  panel.style.transform = `translate(${x}px, ${y}px)`;
}

function drawFrame(width, height) {
  drawBackground(width, height);

  maskCtx.setTransform(pixelRatio, 0, 0, pixelRatio, 0, 0);
  maskCtx.globalAlpha = 1;
  maskCtx.globalCompositeOperation = "source-over";
  maskCtx.clearRect(0, 0, width, height);
  drawStrandSet(maskCtx, strands, height + strandBleed * 2, 0, 0, -strandBleed, height * 0.45);

  if (cameraLive()) {
    drawCamera(width, height);
    paintSlices(height);
  }

  paintGlint(width, height);

  const shiftX = viewX * 14;
  const shiftY = viewY * 10;
  viewCtx.setTransform(pixelRatio, 0, 0, pixelRatio, 0, 0);
  viewCtx.globalAlpha = 0.25;
  viewCtx.drawImage(mask, shiftX + 7, shiftY + 10, width, height);
  viewCtx.globalAlpha = 1;
  viewCtx.drawImage(mask, shiftX, shiftY, width, height);
  placePanel();
}

function frame() {
  if (!running) return;

  const width = window.innerWidth;
  const height = window.innerHeight;
  pixelRatio = bufferRatio(width);

  resizeCanvas(view, viewCtx, width, height, pixelRatio);
  resizeCanvas(mask, maskCtx, width, height, pixelRatio);
  if (cameraOn) resizeCanvas(cameraFrame, cameraCtx, width, height, pixelRatio);
  else if (cameraFrame.width > 1) {
    cameraFrame.width = 1;
    cameraFrame.height = 1;
  }

  if (width !== layoutWidth) buildStrands(width);
  bakeStrand(height);

  updateViewer();
  drawFrame(width, height);

  if (sceneSettled() || document.hidden) {
    running = false;
    return;
  }

  requestAnimationFrame(frame);
}

function start() {
  if (running) return;
  running = true;
  lastFrame = 0;
  requestAnimationFrame(frame);
}

function pointerPosition(event) {
  const bounds = view.getBoundingClientRect();
  targetX = clamp(((event.clientX - bounds.left) / bounds.width) * 2 - 1, -1, 1);
  targetY = clamp(((event.clientY - bounds.top) / bounds.height) * 2 - 1, -1, 1);
}

window.addEventListener("pointermove", (event) => {
  if (cameraOn) return;
  pointerPosition(event);
  start();
});

window.addEventListener("pointerdown", (event) => {
  if (cameraOn || event.target === cameraButton || event.target === exportButton) return;
  pointerPosition(event);
  start();
});

window.addEventListener("pointerleave", () => {
  if (cameraOn) return;
  targetX = 0;
  targetY = 0;
  start();
});

async function enableCamera() {
  if (!window.isSecureContext || !navigator.mediaDevices?.getUserMedia) {
    setStatus("The camera needs a secure page, such as localhost or https. Move the pointer to shift the curtain.");
    return;
  }

  cameraButton.disabled = true;
  setStatus("Asking for the camera…");

  try {
    stream = await navigator.mediaDevices.getUserMedia({
      audio: false,
      video: {
        facingMode: "user",
        width: { ideal: 640 },
        height: { ideal: 480 },
      },
    });
    video.srcObject = stream;
    await video.play();
    cameraOn = true;
    previousMotion = null;
    document.body.classList.add("camera-on");
    cameraButton.textContent = "Turn off camera";
    setStatus("Camera on. Move in front of it and the curtain follows.");
    start();
  } catch (error) {
    cameraOn = false;
    document.body.classList.remove("camera-on");
    const blocked = error && (error.name === "NotAllowedError" || error.name === "PermissionDeniedError" || error.name === "SecurityError");
    setStatus(
      blocked
        ? "Camera blocked. Allow camera access for this page in the browser, or move the pointer instead."
        : "The camera could not start. Move the pointer to shift the curtain."
    );
  } finally {
    cameraButton.disabled = false;
  }
}

function disableCamera() {
  if (stream) {
    stream.getTracks().forEach((track) => track.stop());
  }
  stream = null;
  video.srcObject = null;
  cameraOn = false;
  document.body.classList.remove("camera-on");
  previousMotion = null;
  targetX = 0;
  targetY = 0;
  cameraButton.textContent = "Turn on camera";
  setStatus("Camera off. Move the pointer to shift the curtain.");
  start();
}

cameraButton.addEventListener("click", () => {
  if (cameraOn) disableCamera();
  else enableCamera();
});

function exportFrame() {
  const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, "-");
  const link = document.createElement("a");
  link.href = view.toDataURL("image/jpeg", 0.92);
  link.download = `tinsel-curtain-${stamp}.jpg`;
  link.click();
}

exportButton.addEventListener("click", exportFrame);

strandImage.onload = start;
strandImage.onerror = () => {
  setStatus("The tinsel strand image did not load.");
};

window.addEventListener("resize", () => {
  layoutWidth = 0;
  start();
});

document.addEventListener("visibilitychange", () => {
  if (!document.hidden) start();
});

if (strandImage.complete && strandImage.naturalWidth) start();
