// A request drives to Technitium, is answered, and drives back as a response.
// Everything derives from one clock, so pausing only has to stop the clock.
const OUT = 2300;
const WORK = 1300;
const BACK = 2300;
const TURN = 400;
const REST = 900;
const CYCLE = OUT + WORK + BACK + TURN + REST;
const LEAD = 500;

const reduced = matchMedia("(prefers-reduced-motion: reduce)");
const stage = document.querySelector<HTMLElement>(".stage");
const controls = document.querySelector<HTMLFormElement>(".controls");
const toggle = document.querySelector<HTMLButtonElement>(".playback");

const scenes = [...document.querySelectorAll<SVGSVGElement>(".scene")].map((svg) => ({
  tower: Number(svg.dataset["tower"]),
  deck: Number(svg.dataset["deck"]),
  plate: svg.querySelector(".plate"),
  lights: [...svg.querySelectorAll(".light")],
  labels: [...svg.querySelectorAll<SVGGElement>(".client")],
  cables: [...svg.querySelectorAll<SVGPathElement>(".cable")].map((element) => ({
    element,
    foot: Number(element.dataset["foot"]),
  })),
  trucks: [...svg.querySelectorAll<SVGGElement>(".truck")].map((element) => {
    const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
    path.setAttribute("d", element.dataset["path"] ?? "");
    return {
      element,
      path,
      client: element.dataset["client"],
      length: path.getTotalLength(),
      scale: Number(element.dataset["scale"]),
      vehicle: element.querySelector(".vehicle"),
      cab: element.querySelector(".cab"),
      cargo: element.querySelector(".cargo"),
      wheels: [...element.querySelectorAll(".wheel")],
    };
  }),
}));
type Scene = (typeof scenes)[number];
type Truck = Scene["trucks"][number];

const clamp = (value: number) => Math.min(1, Math.max(0, value));
const ease = (t: number) => (t < 0.5 ? 2 * t * t : 1 - (2 - 2 * t) ** 2 / 2);
const checked = (name: string) =>
  controls?.querySelector<HTMLInputElement>(`input[name=${name}]:checked`)?.value ?? "";

/** The HTTP status that the selected example returns to this client. */
function statusFor(client: string) {
  const reply = document.querySelector(
    `.replies [data-client="${client}"][data-operation="${checked("operation")}"] strong`,
  );
  return String(parseInt(reply?.textContent ?? "200", 10));
}

function place(truck: Truck, progress: number, facing: number, cargo: string, travelled: number) {
  const at = progress * truck.length;
  const point = truck.path.getPointAtLength(at);
  const back = truck.path.getPointAtLength(Math.max(0, at - 1));
  const front = truck.path.getPointAtLength(Math.min(truck.length, at + 1));
  const angle = (Math.atan2(front.y - back.y, front.x - back.x) * 180) / Math.PI;
  truck.element.setAttribute("transform", `translate(${point.x} ${point.y}) rotate(${angle}) scale(${truck.scale})`);
  // The vehicle mirrors when it turns around. Its cargo text has to stay readable.
  truck.vehicle?.setAttribute("transform", `scale(${facing} 1)`);
  truck.cargo?.setAttribute("transform", `translate(${-17 * facing} -24) scale(${Math.abs(facing)} 1)`);
  if (truck.cargo && truck.cargo.textContent !== cargo) truck.cargo.textContent = cargo;
  const spin = ((travelled * truck.length) / (8 * truck.scale)) * (180 / Math.PI);
  for (const wheel of truck.wheels) wheel.setAttribute("transform", `rotate(${spin})`);
  return point;
}

function draw(scene: Scene, client: string, time: number) {
  const working = time - OUT;
  const returning = working - WORK;
  const progress = returning < 0 ? ease(clamp(time / OUT)) : 1 - ease(clamp(returning / BACK));
  const turnedBack = ease(clamp((working - WORK + TURN) / TURN));
  const turnedHome = ease(clamp((returning - BACK) / TURN));
  const facing = 1 - 2 * turnedBack + 2 * turnedHome;
  const cargo = facing < 0 ? statusFor(client) : "token";

  for (const truck of scene.trucks) {
    if (truck.client !== client) {
      place(truck, 0, 1, "token", 0);
      truck.cab?.classList.remove("rewritten");
      continue;
    }
    const point = place(truck, progress, facing, cargo, returning < 0 ? progress : 2 - progress);
    truck.cab?.classList.toggle("rewritten", point.x > scene.tower);
    scene.plate?.classList.toggle("busy", Math.abs(point.x - scene.tower) < 62 * truck.scale);
    const onDeck = Math.abs(point.y - scene.deck) < 1;
    for (const cable of scene.cables) {
      const load = onDeck ? clamp(1 - Math.abs(point.x - cable.foot) / (80 * truck.scale)) : 0;
      cable.element.style.strokeWidth = String(1.25 + 2.25 * load);
    }
  }
  scene.lights.forEach((light, i) => {
    light.classList.toggle("on", working >= i * 180 && returning < i * 90);
  });
  for (const label of scene.labels) label.classList.toggle("active", label.dataset["client"] === client);
}

let client = checked("client");
let time = -LEAD;
let paused = false;
let visible = false;
let frame = 0;
let last = 0;
try {
  paused = localStorage.getItem("bridge-paused") === "1";
} catch {
  // Storage can be blocked. The bridge then starts moving, and the button still works.
}

const render = () => scenes.forEach((scene) => draw(scene, client, time));

function tick(now: number) {
  time += Math.min(now - last, 100);
  last = now;
  if (time >= CYCLE) {
    time = 0;
    client = client === "pdns" ? "desec" : "pdns";
  }
  render();
  frame = requestAnimationFrame(tick);
}

function update() {
  const running = !paused && !reduced.matches && visible && !document.hidden;
  cancelAnimationFrame(frame);
  stage?.classList.toggle("playing", running);
  if (toggle) {
    toggle.hidden = reduced.matches;
    toggle.classList.toggle("paused", paused);
    const label = toggle.querySelector("span");
    if (label) label.textContent = paused ? "Play" : "Pause";
    toggle.setAttribute("aria-label", paused ? "Play bridge animation" : "Pause bridge animation");
  }
  if (!running) return;
  last = performance.now();
  frame = requestAnimationFrame(tick);
}

/** Start over with the selected client, or show its request delivered when motion is off. */
function restart() {
  client = checked("client");
  time = paused || reduced.matches ? OUT + WORK - TURN : 0;
  render();
  update();
}

toggle?.addEventListener("click", () => {
  paused = !paused;
  try {
    localStorage.setItem("bridge-paused", paused ? "1" : "0");
  } catch {
    // The choice still applies to this page.
  }
  update();
});

controls?.addEventListener("change", () => {
  controls.closest("section")?.classList.add("switched");
  restart();
  if (paused || reduced.matches) return;
  for (const truck of scenes.flatMap((scene) => scene.trucks)) {
    truck.element.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 300, easing: "ease-out" });
  }
});

for (const label of scenes.flatMap((scene) => scene.labels)) {
  label.addEventListener("click", () => document.getElementById(`client-${label.dataset["client"]}`)?.click());
}

reduced.addEventListener("change", restart);
document.addEventListener("visibilitychange", update);
if (stage) {
  new IntersectionObserver(
    ([entry]) => {
      visible = entry?.isIntersecting ?? false;
      update();
    },
    { threshold: 0.25 },
  ).observe(stage);
}

restart();
if (!paused && !reduced.matches) time = -LEAD;
