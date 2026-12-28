// Applies the saved mail theme and colour mode before the first paint, so the
// page never flashes in the wrong theme. Loaded by index.html. Mirrors
// applyPreferencesToDocument in src/lib/preferences.tsx.
(function () {
  var p = {};
  try {
    p = JSON.parse(localStorage.getItem("saasmail.preferences") || "{}");
  } catch (e) {}
  var ui = ["gmail", "outlook"].indexOf(p.uiTheme) >= 0 ? p.uiTheme : "default";
  var mode =
    p.colorMode === "light" || p.colorMode === "dark"
      ? p.colorMode
      : window.matchMedia &&
          window.matchMedia("(prefers-color-scheme: dark)").matches
        ? "dark"
        : "light";
  var r = document.documentElement;
  r.setAttribute("data-ui", ui);
  r.setAttribute("data-mode", mode);
  r.setAttribute(
    "data-density",
    p.density === "compact" ? "compact" : "comfortable",
  );
  var palettes = ["ink", "slate", "indigo", "forest", "claret", "paper"];
  r.setAttribute(
    "data-palette",
    palettes.indexOf(p.palette) >= 0 ? p.palette : "navy",
  );
})();
