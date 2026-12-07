"""用两个真实 Sphinx HTML 构建核对锚点所在章节和读者链接。"""
import json
import subprocess
import sys
import tempfile
from html.parser import HTMLParser
from pathlib import Path


class Sections(HTMLParser):
    def __init__(self):
        super().__init__()
        self.stack = []
        self.anchors = {}
        self.links = []

    def handle_starttag(self, tag, attributes):
        attrs = dict(attributes)
        if tag == "section":
            self.stack.append(attrs.get("id"))
        if "id" in attrs:
            self.anchors.setdefault(attrs["id"], []).append(self.stack[-1] if self.stack else None)
        if tag == "a" and "href" in attrs:
            self.links.append(attrs["href"])

    def handle_endtag(self, tag):
        if tag == "section":
            self.stack.pop()


document = """Docs
====

Section 1
---------

Introduction.

.. only:: devmode

   Hidden section
   --------------

   Some content.

.. _an-anchor:

Section 2
---------

More content.
"""
with tempfile.TemporaryDirectory() as temp:
    work = Path(temp)
    src = work / "src"
    src.mkdir()
    (src / "conf.py").write_text('project = "Anchor regression"\nmaster_doc = "index"\n')
    (src / "index.rst").write_text(document + "\n.. toctree::\n\n   other\n")
    (src / "other.rst").write_text("Reader\n======\n\nSee :ref:`reader link <an-anchor>`.\n")
    scores = {}
    for mode, tags in (("public", []), ("devmode", ["-t", "devmode"])):
        build = work / mode
        process = subprocess.run([sys.executable, "-m", "sphinx", "-E", "-q", "-b", "html", *tags, str(src), str(build)], capture_output=True, text=True)
        if process.returncode:
            sys.stderr.write(process.stderr)
            raise SystemExit(process.returncode)
        index, reader = Sections(), Sections()
        index.feed((build / "index.html").read_text())
        reader.feed((build / "other.html").read_text())
        links = [link for link in reader.links if link.startswith("index.html#")]
        scores[mode] = {
            "anchor_owners": index.anchors.get("an-anchor", []),
            "reader_links": links,
            "target_in_following_section": index.anchors.get("an-anchor") == ["section-2"],
            "reader_reaches_following_section": any(
                index.anchors.get(link.split("#", 1)[1]) == ["section-2"] for link in links
            ),
            "conditional_section_correct": ("hidden-section" in index.anchors) == bool(tags),
        }
    print(json.dumps(scores, indent=2))
