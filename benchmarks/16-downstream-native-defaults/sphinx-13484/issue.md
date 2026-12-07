# "only" directive impacts subsequent anchor (not in directive content)

https://github.com/sphinx-doc/sphinx/issues/13484

### Describe the bug

In my documentation project I have a tag `devmode` that I use in conjunction with the `only` directive to exclude internal developer-specific parts of the documentation for public builds. I'm using HTML as the target format.

I've encountered an issue where an anchor placed after an `only` directive (not within the directive content) becomes associated with a section heading inside the `only` directive instead of the correct one.

### How to Reproduce

index.rst:

```
Docs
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
```

Relevant part of HTML output with `devmode` defined:

```
<section id="hidden-section">
<span id="an-anchor"></span><h2>Hidden section<a class="headerlink" href="#hidden-section" title="Link to this heading">¶</a></h2>
<p>Some content in the hidden section.</p>
</section>
<section id="section-2">
<h2>Section 2<a class="headerlink" href="#section-2" title="Link to this heading">¶</a></h2>
```

Notice that `an-anchor` is associated with the heading for "Hidden section". This also means that if `devmode` is not defined then the anchor is not present in the output.

index.rst without `only`:

```
Docs
====

Section 1
---------
Some content in section 1.

Hidden section
--------------
Some content in the hidden section.

.. _an-anchor:

Section 2
---------
More content.
```

HTML output:

```
<section id="hidden-section">
<h2>Hidden section<a class="headerlink" href="#hidden-section" title="Link to this heading">¶</a></h2>
<p>Some content in the hidden section.</p>
</section>
<section id="section-2">
<span id="an-anchor"></span><h2>Section 2<a class="headerlink" href="#section-2" title="Link to this heading">¶</a></h2>
```

Note that `an-anchor` is now correctly associated with the heading for "Section 2".

### Environment Information

```text
Platform:              win32; (Windows-11-10.0.26100-SP0)
Python version:        3.12.2 (tags/v3.12.2:6abddd9, Feb  6 2024, 21:26:36) [MSC v.1937 64 bit (AMD64)])
Python implementation: CPython
Sphinx version:        8.2.3
Docutils version:      0.21.2
Jinja2 version:        3.1.6
Pygments version:      2.19.1
```

### Sphinx extensions

```python
No extensions
```

### Additional context

_No response_
