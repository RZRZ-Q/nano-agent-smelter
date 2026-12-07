# Make columns in the report Test Details table resizable

Closes #5768.

Drag the boundary between two headings in the report’s **Test Details** table to resize the visible columns on either side. The table keeps its overall width. Hidden columns keep their show controls, and clicking a heading still sorts the rows.

This implements the interaction in [René’s demo](https://github.com/robotframework/robotframework/issues/4409#issuecomment-5427869248). It includes two Jasmine specs that measure cell widths and a short note in the User Guide.

## Verification

- In Chromium, using a report generated with the installed wheel, an 80 px drag widened the Name cells by 80 px without changing the row order. With Documentation hidden, a 25 px drag adjusted only Name and Metadata.
- Both new Jasmine specs fail on the original code and pass with this patch. The existing suite reports the same 30 failed assertions on both revisions.
- All 2,456 Python unit tests and all 172 Rebot and reporting acceptance tests passed. The full Linux acceptance run passed 7,152 of 7,161 tests on both revisions without a display. With Xvfb and scrot, all ten tests in the affected Screenshot suite passed on both.
