// Content rises as it scrolls into view, once per visit. Nothing is hidden beforehand,
// so the page stays complete without this script.
if (!document.documentElement.classList.contains("seen")) {
  const initial = new Set<Element>();
  const observer = new IntersectionObserver((entries) => {
    for (const { target, isIntersecting } of entries) {
      const first = !initial.has(target);
      initial.add(target);
      if (!isIntersecting) continue;
      observer.unobserve(target);
      if (!first) target.classList.add("rise");
    }
  });
  const parts = "section:not(.translation) > :is(h2, .description, .types, h3, table), .steps > li, .columns > div, .notes > .card";
  for (const part of document.querySelectorAll(parts)) observer.observe(part);
}
