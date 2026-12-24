// Runs before the first paint, so the popup never flashes the wrong theme.
// With nothing saved, the popup follows the system theme.
const savedTheme = localStorage.getItem("theme");
if (savedTheme) document.documentElement.dataset.theme = savedTheme;
