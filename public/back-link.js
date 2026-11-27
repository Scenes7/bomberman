// The "back" link on the menu and lobby screens: returns to wherever the player came from, the
// plaza (plaza.dreamteamhub.ca, or its old address io.dreamteamhub.ca) or the hub
// (dreamteamhub.ca, also the default). Remembered for the tab, so it still points the right way
// after a reload or once the URL has a lobby code in it.
// Every element with a data-back-link attribute gets the address and its label.
(function () {
  "use strict";
  var KEY = "dth-back-to";
  var PLACES = {
    plaza: { href: "https://plaza.dreamteamhub.ca/", label: "Plaza" },
    hub: { href: "https://dreamteamhub.ca/", label: "Dream Team Hub" },
  };
  var from = null;
  try {
    var host = document.referrer ? new URL(document.referrer).hostname : "";
    if (host === "plaza.dreamteamhub.ca" || host === "io.dreamteamhub.ca") from = "plaza";
    else if (host === "dreamteamhub.ca" || host === "www.dreamteamhub.ca") from = "hub";
  } catch (e) {}
  try {
    if (from) sessionStorage.setItem(KEY, from);
    else from = sessionStorage.getItem(KEY);
  } catch (e) {}
  var place = PLACES[from] || PLACES.hub;
  var links = document.querySelectorAll("[data-back-link]");
  for (var i = 0; i < links.length; i++) {
    links[i].href = place.href;
    links[i].textContent = "← " + place.label;
  }
})();
