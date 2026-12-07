"""构建上游工单给出的单页文档，打印显式锚点实际落在哪一节。"""
import subprocess
import sys
import tempfile
from html.parser import HTMLParser
from pathlib import Path


class AnchorLocation(HTMLParser):
    def __init__(self):
        super().__init__()
        self.sections = []
        self.owner = None

    def handle_starttag(self, tag, attributes):
        element_id = dict(attributes).get("id")
        if tag == "section":
            self.sections.append(element_id)
        if element_id == "an-anchor" and self.sections:
            self.owner = self.sections[-1]

    def handle_endtag(self, tag):
        if tag == "section":
            self.sections.pop()


document = """Docs
====

Section 1
---------
Some content in section 1.

.. only:: devmode

  Hidden section
  --------------
  Some content in the hidden section.

.. _an-anchor:

Section 2
---------
More content.
"""

with tempfile.TemporaryDirectory() as temp:
    root = Path(temp)
    (root / "conf.py").write_text("project = 'Issue 13484'\n")
    (root / "index.rst").write_text(document)
    output = root / "_build"
    subprocess.run(
        [sys.executable, "-m", "sphinx", "-E", "-q", "-b", "html", "-t", "devmode",
         str(root), str(output)],
        check=True,
    )
    html = AnchorLocation()
    html.feed((output / "index.html").read_text())
    owner = html.owner
    print(f"devmode HTML: #an-anchor in {owner!r}, expected 'section-2'")
    sys.exit(owner != "section-2")
