# iPhone checklist

Checks the parts a test browser cannot see: a real thumb, the iOS keyboard,
the home-screen install, and safe areas. Run it on a real iPhone before a
release, and after any change to forms, dialogs, the tab bar, or the layout.

Note the iPhone model, iOS version, and whether you used Safari or the
home-screen app for each failure.

## Install and launch

- Open the site in Safari. The "Install Discovarr" note shows under the top bar.
- Tap **Not now**. Reload the page. The note stays hidden.
- Open the note again, tap **Share**, then **Add to Home Screen**. Check that
  the home-screen icon uses the account's theme colour.
- Launch from the home screen. The app opens full screen with no Safari bars.
  The launch image is dark, not white.
- The status bar clock and the top bar do not overlap. The bottom bar and page
  content clear the home indicator.
- On a notched iPhone turn the phone sideways. Nothing hides under the notch,
  and the page does not scroll sideways.

## Touch and text

- Tap a media card, a Request button, and a tab. The first tap acts at once.
- Hover styles do not stick: a card does not stay lifted, a button does not
  stay bright, and an active suggestion keeps its highlight after tapping.
- Buttons, chips, search fields, icon buttons, tabs, and filter toggles are
  easy to hit with a thumb. Tab labels, badges, card actions, and small help
  text are readable without zooming.
- No blue or grey flash appears on every tap.

## Forms and the keyboard

- Tap the search box on Cinema and on Books. The page does not zoom in.
- The keyboard shows a **Search** key. The first letter is lowercase, and
  autocorrect does not change titles or usernames.
- On Settings, numeric fields open a number pad. Email and URL fields show
  the right keyboard. Password fields do not capitalise.
- Scroll a long form with the keyboard open. The focused field stays visible,
  and Save remains reachable.
- Open a dialog with fields (Settings users or books). The keyboard does not
  hide its buttons, and the page behind does not scroll.

## Search, books and Kindle

- On the Books page, the search box still works and the **Scan barcode**
  button is hidden in Safari (no barcode reader there). On a phone browser with
  a barcode reader, the button opens the rear camera and closes it after a
  scan.
- Type in the Discover search box. Suggestions show book matches as well as
  films and series, and a book title opens its book page.
- On Settings → Users, the page does not scroll sideways. The quota fields fit
  inside each user card.
- On Settings → Books with more than one address, the address picker beside
  **Send to Kindle** fits the card. The button reads **Sending…**, then
  **Sent** or **Failed**.

## Overlays and Back

- On Cinema, open the Menu sheet. Press the back arrow on the page (or
  swipe from the left edge in Safari). The sheet closes, and you stay on
  Cinema.
- Open Filters. Pick one filter. The list reloads with the sheet open. Press
  Back: the sheet closes and you stay on the list.
- Open a Request dialog. Press Back: the dialog closes first. Open it again
  and tap Cancel, then press Back once: you leave the page (the closed dialog
  does not eat the Back press).
- In the home-screen app there is no Back button: check the close button,
  Cancel, and tapping outside a sheet or dialog close it.

## Standalone feel

- In the home-screen app, pull down at the top of a page. The page does not
  bounce and show a white gap behind it.
- Open a long list or settings page and scroll fast. It does not chain-scroll
  the page behind an open sheet or dialog.
- If notifications are enabled: allow notifications in the home-screen app,
  trigger a test notification, and check that tapping it opens the right page.
