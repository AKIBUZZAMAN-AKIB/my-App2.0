# Academic (VU Hub, built-in page)

The Academic page shows Varendra University notices, documents and the academic calendar from the
web, and keeps a CGPA calculator on the device. These tools read and change the page's saved
settings (the calculator and the chosen department); the notices themselves come from the web and
are not part of this data. An open Academic page reloads by itself after a change.

## Data (`academic.read`)

- `dept`: the department key (all, business, cse, economics, eee, english, ihc, jcms, law, nfe,
  pharmacy, political, public-health, sociology).
- `cgpa`: the current CGPA (0 to 4) and `credits`: the credits completed before this semester.
- `rows`: this semester's courses, each `{ id, code, credits, grade }`. Grades use the VU scale:
  A+ 4.00, A 3.75, A- 3.50, B+ 3.25, B 3.00, B- 2.75, C+ 2.50, C 2.25, D 2.00, F 0.
- `desired`: the target CGPA, and `future`: the credits still to take.

The page computes: semester GPA = sum(credits x grade points) / sum(credits) over rows with
credits above 0; new CGPA = (cgpa x credits + semester points) / (credits + semester credits);
the GPA needed for the target = (desired x (completed + future) - cgpa x completed) / future.

## Tools

- `academic.setCgpaInputs`: any of `cgpa`, `credits`, `desired`, `future`, `dept`.
- `academic.addCourse`: `code`, `credits` (default 3), `grade` (default A).
- `academic.updateCourse` / `academic.removeCourse`: the row's `id` from `academic.read`.

Every change asks the user for permission first, and can be undone. If a tool answers
`STORAGE_EMPTY`, the calculator has never been saved on this device: ask the user to open the
Academic page and change any calculator value once.
