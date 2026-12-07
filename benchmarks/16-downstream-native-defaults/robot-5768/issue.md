# Report: Make columns in test case table resizable

https://github.com/robotframework/robotframework/issues/5768

This is a spin-off from discussion how to enhance showing test metadata (#4409) in reports. [René's comment](https://github.com/robotframework/robotframework/issues/4409#issuecomment-5427869248) shows the feature in action.

I believe that resizable columns are a nice improvement and deserves its own issues.

## Demonstration linked by the issue

https://github.com/robotframework/robotframework/issues/4409#issuecomment-5427869248

@pekkaklarck 

What do you think about a small issue, that does slight optimizations to that `report.html` table?

With the following features:
1. Resizable column width
2. automatic size calculation, so that columns without or with short information, like status or message, might be smaller if they do not need the space.
3. metadata table as in the screenshot
4. tags in rows or in a grid/table. We always have two lines in a table, because the start/end and therefore, we could also always distribute the tags over two lines.

<img width="1688" height="532" alt="Image" src="https://github.com/user-attachments/assets/3d595893-449b-447c-93d5-bf79ce472688" />

https://github.com/user-attachments/assets/bce64f2e-2d12-4bf2-9e33-9fc64aec08d1
