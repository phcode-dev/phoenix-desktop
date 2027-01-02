/* The card over a project tab whose page does not respond or crashed. See ../project-tabs.js. */
(function () {
    const HUNG_ICON = '<svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" ' +
        'stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M4 1.8h8M4 14.2h8M4.8 1.8c0 ' +
        '3.4 3.2 4 3.2 6.2s-3.2 2.8-3.2 6.2M11.2 1.8c0 3.4-3.2 4-3.2 6.2s3.2 2.8 3.2 6.2"/></svg>';
    const CRASHED_ICON = '<svg viewBox="0 0 16 16" width="15" height="15" fill="currentColor"><path d="M8 1.3c.5 ' +
        '0 .95.27 1.2.7l5.9 10.3c.5.9-.13 2-1.2 2H2.1c-1.07 0-1.7-1.1-1.2-2L6.8 2c.25-.43.7-.7 1.2-.7z"/>' +
        '<path d="M8 5.6v3.8" stroke="#1b1b1b" stroke-width="1.5" stroke-linecap="round"/>' +
        '<circle cx="8" cy="11.8" r=".9" fill="#1b1b1b"/></svg>';

    const card = document.querySelector(".card");
    const buttons = document.querySelector(".buttons");

    window.tabProblem.onState(function (state) {
        const crashed = state.kind === "crashed";
        // the language of Phoenix, which the text of the card is in
        document.documentElement.lang = state.lang || "en";
        document.body.className = crashed ? "crashed" : "hung";
        document.querySelector(".icon").innerHTML = crashed ? CRASHED_ICON : HUNG_ICON;
        document.getElementById("title").textContent = state.title;
        document.getElementById("message").textContent = state.message;
        buttons.textContent = "";
        for (const button of state.buttons) {
            const el = document.createElement("button");
            el.textContent = button.text;
            el.dataset.action = button.action;
            if (button.primary) {
                el.className = "primary";
            }
            buttons.appendChild(el);
        }
        card.hidden = false;
    });

    buttons.addEventListener("click", function (event) {
        const button = event.target.closest("button");
        if (button) {
            window.tabProblem.act(button.dataset.action);
        }
    });
}());
