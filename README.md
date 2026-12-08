# SolverPlug

A Chrome extension that fills **Google Forms** and **Microsoft Forms** with **DeepSeek**: quizzes, surveys, feedback and rating forms. It handles multiple choice, checkboxes, dropdowns, linear scales, **star / heart ratings**, **Likert and NPS** scales, grids, **ranking (drag-to-order)**, **dates, times and durations**, number boxes, short answers and paragraphs, and it can see **pictures, graphs and diagrams** and read **formulas**. Economics cost tables are also checked locally, without a key.

Written answers come out short, in lowercase, with no punctuation and slightly messy, like:

> because of rayleigh scattering shorter blue wavelengths get scattered way more by air molecules so thats what we see

## Install from GitHub

1. On the [SolverPlug repository](https://github.com/anant-x/solverplug), choose **Code → Download ZIP** and extract it. If you already use Git, you can clone the repo instead. You’ll need access to the private repository.
2. In desktop Chrome, open `chrome://extensions` and turn on **Developer mode**.
3. Click **Load unpacked** and select the extracted folder that contains `manifest.json`, not the ZIP. Keep that folder on disk while the extension is installed.
4. Pin **SolverPlug** from Chrome’s Extensions menu. For model-assisted answers, open **Settings**, enter your own DeepSeek API key, and click **Check key**. The local cost-table calculator works without a key.
5. Refresh any Google Forms or Microsoft Forms tabs that were already open.

**First run:** Try **Fill This Page** on a practice form you own or have permission to automate. Review the suggested answers. SolverPlug does not submit forms. When model assistance is enabled, relevant form questions and images may be sent to DeepSeek; avoid using it with sensitive forms unless you’re allowed to share that data.

**Update an unpacked install:** Replace the files in the same folder with the latest copy, click **Reload** on SolverPlug’s card at `chrome://extensions`, then refresh the form tab.

## Use

Open a form. You get three ways to start it:

- **Floating assistant** (bottom right of the form): press **Fill This Page**. Drag it by its title bar to any corner (it remembers), or click the title bar to tuck it into a small pill. The pill still shows progress, and a green **Done** when it finishes.
- **Extension popup**: shows the detected form, how many questions it found and whether there are more pages. Press **Fill This Page** or **Next Page & Fill**.
- **Keyboard**: <kbd>Alt</kbd>+<kbd>Shift</kbd>+<kbd>S</kbd> fills the current page.

After a page is filled:

- While it works, the Fill button fills up like a progress bar as the answers stream in (*Answering 4 of 7…*).
- A blue **✓ answer** bubble appears under each question so you can check it quickly. Hover over it to see a one-line reason for the choice.
- Questions it couldn't do get a soft **orange outline**. Press **Show me** in the assistant to jump to them one by one. These are things like personal questions when **Your details** is empty, date of birth, file uploads, or an answer the form still wouldn't accept.
- An answer DeepSeek had to guess (an unreadable picture, missing information) is filled in but marked **"a guess, check this one"** in orange, and the status counts the guesses.
- If the form rejects an answer (*"Must be at least 30 characters"*, *"Enter a number between 1 and 10"*, *"Must be a valid email"*), SolverPlug asks again with the form's own message and fills the corrected answer.
- When no listed option fits and the question has an **Other:** box, the answer goes in that box.
- If the form has more pages, the assistant asks *"Go to the next page and fill it?"*. Turn on **Auto-advance** to make it go through every page without asking.
- **Backsweep**: after the last page it goes **back through every page**, fills anything still empty (an answer that didn't stick, a question that failed), then returns to the last page. Questions you or it already answered are left alone. Turn it off in settings if you don't want it.
- **It never presses Submit.** Check the answers and submit yourself.

- The popup lists every question on the page under **On this page**, with the answer it picked and a mark for anything to check. Tap one to jump to it on the form.

The **Ask** tab in the popup works on any site. Type a question, paste a screenshot, or select **Add image** for up to six images, then press **Solve** (or <kbd>Ctrl</kbd>+<kbd>Enter</kbd>, <kbd>⌘</kbd>+<kbd>Enter</kbd> on a Mac). For a follow-up about an earlier table, attach the table and follow-up in the same solve.

## Cost tables

Open **Cost tables** and paste cells from a spreadsheet, including the column headings. **Import table** accepts screenshots, CSV and TSV files. You can also paste an image into **Source cells**. Check imported digits and edit the cells directly. The popup restores the draft and market price for the same tab during the browser session. **Clear** removes the draft.

- For a firm, include an output column called Q or Output and costs such as AVC, TVC, TC or MC. Enter a market price to compare production with shutdown. **Show calculation by row** displays revenue, variable cost and their difference. A Profit column appears when total and fixed cost are available. The calculator lists ties and shows shutdown and break-even prices when the data support them.
- For plant choice, give each average-cost column a heading such as Small plant or Large plant. The calculator compares the row minima and identifies the lowest price. Screenshots with unreadable output labels use row numbers.
- Choose **Ask about this table** to attach the edited figures to a follow-up. The attachment is a snapshot and can be removed in Ask. For supported cost questions the calculation runs locally. With a DeepSeek key, a general question can send the attached figures to the model.

On a mixed form, SolverPlug fills locally supported questions without a key and marks the rest for review. In the popup, **Show only questions to check** filters the answer list. Tap a row to jump to the question.

## Look and feel

The popup and the floating assistant are styled after Apple's apps: frosted glass, iOS-style switches and segmented controls, a sliding Settings screen, and spring animations. They follow your system's **light or dark mode**, and animations calm down if your system has *reduce motion* turned on. Text uses your system font (San Francisco on a Mac, Segoe UI on Windows), with a bundled copy of Inter elsewhere.

## Ranking questions (Microsoft Forms)

For "put these in the right order" questions, DeepSeek works out the order and the extension reorders the items for you. Microsoft Forms builds ranking a few different ways, so it tries each way of moving an item until one works: the up/down arrows, keyboard reordering (Alt+↑, Ctrl+↑, or Space to pick up, ↑, Space to drop), a mouse drag, then HTML drag-and-drop. It remembers which one worked. It checks the real order after every move. If an item still won't move, the question is outlined in orange with the order written underneath (**➜ drag into this order: 1. … 2. …**) so you can drag the items yourself.

If the items already start in the right order, it moves one down and back up anyway, because Forms may not save a ranking nobody touched.

## Pictures and graphs

`deepseek-flash` can look at images, so pictures on the form are sent to DeepSeek along with the questions:

- **Question pictures**: graphs, diagrams, tables, or a whole question that's just an image. It's told to read axes, scales, where curves cross and which labelled areas are where.
- **Picture options**: each one is labelled (`option 2 [image 3]`) so DeepSeek can pick the right picture.
- **Pictures between questions** (like a fact sheet) are sent as context for the page.
- **"The following questions are about this diagram"**: the diagram is also sent with the later questions in that section that don't show it again.

It gets each picture in this order: download it in the page, copy the already-loaded image, let the extension download it, then take a screenshot of it. The extension has access to all sites so the download and screenshot steps work wherever a form keeps its images. It still only runs on Google Forms and Microsoft Forms pages. If a picture still can't be loaded, the answer is marked **"a guess, the picture couldn't be read"**, and **Copy Page Diagnostics** shows what failed.

Each picture adds roughly 0.01–0.03¢. If the model you pick can't take images, the extension notices and falls back to reading the text in the pictures with [Tesseract](https://github.com/naptha/tesseract.js) OCR, which runs locally. OCR only gets words and numbers, not the lines of a graph, so graph answers are less reliable in that mode.

## Formulas

Formulas (MathML, MathJax, KaTeX, or formula images with alt text) are written out as text, e.g. `∑_{i=1}^Q(P−MC_i)`, including formulas in the text under a question title and in the answer options. A formula drawn with no text behind it is screenshotted and sent as a picture. If it can't be read at all, the answer is marked **"a guess, the formula couldn't be read"** in orange so you know to check it.

## Your details

In **Settings → Your details**, enter your name, email, ID and class. Questions that ask for them (*Full name*, *First name*, *Email*, *Student ID*, *Class*, Google's email box) are filled on your device and **never sent to DeepSeek**. Your details are also blanked out of any other form text before it is sent. Leave a field empty and that question is left for you.

## Surveys and ratings

Opinion questions have no right answer, so SolverPlug answers like a fairly happy respondent: mostly the best or second-best choice (4 of 5 stars, Agree more often than Strongly agree, 8 or 9 out of 10), with a little variety across a grid and no contradictions. To answer your own way, put it in **Extra instructions** in Settings, e.g. *"I found the labs too long and the lectures great"*.

Answers on later pages stay consistent with earlier ones: the questions and answers from earlier pages of the same form are sent along (in that tab only). Written answers come out in the language of the question.

On a number scale the words at each end ("1 = Very unsatisfied … 5 = Very satisfied") are sent with the question, so a reversed scale (1 = Strongly agree) is read the right way round. Dates are typed in the order the box shows (for example M/d/yyyy on Microsoft Forms), and 12-hour times set AM or PM.

## Accuracy

For a discrete competitive-firm cost schedule, SolverPlug compares revenue less variable cost at each listed quantity, including shutdown at zero. For a long-run plant-choice price, it computes the minimum average cost across plants at every output. The extension reuses the preceding table for follow-ups, including when the preceding question was already answered.

The solver reads HTML tables, edited cells and screenshot tables. Firm cost headings accept abbreviations and full names such as **TVC** and **Total variable cost**. Tables drawn with cell borders are read too, and small pictures are read at their own size rather than the enlarged copy sent to DeepSeek. If the text reader encounters a damaged row, it identifies the row to check. With a DeepSeek key, that picture goes to DeepSeek, and the table it copies out is checked with the same calculation. Without a key, crop the whole table or paste spreadsheet cells into **Cost tables** to correct it.

Autofill selects a cost-table answer when the calculation gives a unique result that matches the available choices. A tie, missing table or unmatched result leaves the question open with the reason and pauses automatic navigation. If DeepSeek can transcribe a table, the solver checks that transcription with the same calculation. An unverified suggestion appears in the review note. Small pictures are enlarged before DeepSeek sees them.

- **Double-check** (off by default, in Settings): quiz questions with one right answer (multiple choice, dropdowns, checkboxes and number answers) are asked a second time with high thinking. If both answers match, a guess flag is cleared. If they differ, the second answer is filled and marked **"changed on double-check, check this one"**, and its note shows the first answer. Ratings, opinion scales, questions about you, written answers and calculated cost-table answers are not asked twice. Double-check costs about twice as much and adds a few seconds.
- **Thinking**: the model reasons a little before answering, which catches trick wording like "a higher price of a complement *in production*" or "NOT/EXCEPT" questions.
- **Section context**: text between questions (a case study, a "Real-life Case 2" intro, a section description) is sent with every question in that section. The form title and description are sent too.
- **Question descriptions**: the text under a question's title (often the formula or data the question is about) is sent with it.
- Your name and email shown on the form are removed before anything is sent.

## Cost

The default is **`deepseek-flash` with low thinking**, the cheapest DeepSeek model. A typical 10-question page uses a few thousand tokens, which costs well under 1¢. DeepSeek's off-peak hours are half price. If your account still has the old `deepseek-chat` or `deepseek-reasoner` names saved, they're switched to `deepseek-flash` automatically, because DeepSeek retired those names.

## Settings

The three switches you'll change most are on the popup's main screen under **Page controls**: **Floating assistant**, **Auto-advance** and **Recheck pages**. Everything else is under the gear (top right of the popup).

| Setting | Default | What it does |
| --- | --- | --- |
| Floating assistant | on | Shows the Fill button on the form page. The × on the assistant also turns this off. |
| Auto-advance | off | Goes through every page without asking. |
| Backsweep | on | After the last page, go back through every page, fill anything missed, then return to the last page. |
| Model | `deepseek-flash` | Cheapest. `deepseek-v4-pro` is smarter but costs about 4× as much. "Other" lets you type any model name. |
| Thinking | Low | **Off** is fastest and cheapest but makes more mistakes. **High** is the most accurate but slower and uses more tokens. |
| Extra instructions | – | Context sent with every request, e.g. "year 10 economics, uk spelling". |
| Occasional typos | on | Sometimes swaps two letters in a longer written answer. Never touches short answers, so exact-match quiz answers stay intact. |
| Skip answered questions | on | Leaves anything you filled in yourself alone. |
| Show answers on the form | on | The blue ✓ bubbles. |
| Read pictures and graphs | on | Sends the form's pictures to DeepSeek (OCR if the model can't take images). |
| Double-check answers | off | Asks quiz questions a second time with more thinking and flags any answer that changes. Costs about twice as much. |

## Privacy

- Your API key is stored only in this browser (`chrome.storage.local`).
- Model-assisted requests send the relevant questions and pictures to `api.deepseek.com`. Cost calculations in the Cost tables workspace run locally.
- OCR and cost-table arithmetic run in your browser.
- The extension asks for access to all sites only so it can download or screenshot a form's pictures wherever they're hosted. Its scripts only run on Google Forms and Microsoft Forms pages.

## Troubleshooting

- **"No form on this tab"**: refresh the form page (needed after installing or updating the extension).
- **Questions not detected / wrong count**: click **Copy page diagnostics** at the bottom of the popup. It copies a summary of the page structure that can be used to fix detection.
- **401 / 402 errors**: the key is wrong, or the DeepSeek account has no balance.

## Files

| File | Purpose |
| --- | --- |
| `manifest.json` | Extension manifest (MV3) |
| `content.js` / `content.css` | Reads the form (including formulas and pictures), fills answers, floating assistant |
| `background.js` | DeepSeek API calls (streamed, with pictures), prompt, answer styling, OCR fallback |
| `offscreen.html` / `offscreen.js` | Hidden page that resizes pictures and runs Tesseract OCR |
| `popup.html` / `popup.js` / `popup.css` | The toolbar popup (main screen and Settings) |
| `icons/` | Extension icon (`icon.svg` is the source) |
| `fonts/` | Inter variable font, the fallback UI font (SIL Open Font License 1.1, see `fonts/LICENSE-Inter.txt`) |
| `table-workspace.js` / `table-editor.js` | Interactive table calculator and spreadsheet import |
| `cost-tables.js` / `table-layout.js` | Cost-schedule arithmetic and image table layout |
| `shared.js` | Default settings and model-name migration |
| `lib/tesseract/` | Vendored tesseract.js 7 + English model (Apache-2.0) |
