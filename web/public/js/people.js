// The "who is this?" card.
//
// The server groups faces into people on its own but never guesses a name — it
// cannot know one. This asks, one person at a time, and only about somebody who
// turns up often enough to be worth interrupting for. Answering makes that name
// searchable everywhere, including on the phone.
import { t } from "../i18n.js";
import { state, api, loadAuthorizedUrl } from "./core.js";
import { personCard, personCount, personFace, personForm, personName, personSkip } from "./dom.js";

let current = null;
// The card is only fetched when the gallery loads, not on every view switch —
// a nameless face does not become nameless again while you look at Drive.
let fetched = false;

function hide() {
  current = null;
  personCard.classList.add("hidden");
}

/**
 * Asks the server for the next unnamed face and shows it, or hides the card if
 * there is nobody left to ask about.
 *
 * Failures hide the card rather than surfacing an error: this is an optional
 * prompt nobody asked for, and it must never be the thing that breaks a photo
 * grid — including on a server with no models installed, where the endpoint
 * simply never has anyone to return.
 */
export async function refreshPersonCard() {
  fetched = true;
  if (!state.token) return hide();

  let person = null;
  try {
    ({ person } = await api("/api/people/unnamed"));
  } catch {
    return hide();
  }
  if (!person?.cropUrl) return hide();

  const face = await loadAuthorizedUrl(person.cropUrl);
  if (!face) return hide();

  current = person;
  personFace.src = face;
  personCount.textContent = t("person_seen", { n: person.faceCount });
  personName.value = "";
  syncPersonCard();
}

/** Photos only — the card would make no sense above Drive files or an album list. */
export function syncPersonCard() {
  if (!state.token) {
    // Signing out has to re-arm the fetch, or the next account to sign in on
    // this browser would never be asked about its own people.
    fetched = false;
    return hide();
  }
  personCard.classList.toggle("hidden", !current || state.view !== "photos");
  if (!fetched && state.view === "photos") refreshPersonCard();
}

// An empty name is "skip", which is why the server treats it as dismiss rather
// than as clearing a name.
async function answer(name) {
  if (!current) return;
  const { id } = current;
  hide();
  await api(`/api/people/${id}`, { method: "PATCH", body: JSON.stringify({ name }) }).catch(() => {});
  // Straight on to the next face: naming people is a rhythm, not a one-off.
  refreshPersonCard();
}

personForm.addEventListener("submit", (event) => {
  event.preventDefault();
  answer(personName.value.trim());
});

personSkip.addEventListener("click", () => answer(""));
