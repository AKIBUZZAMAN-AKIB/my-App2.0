/*
This file is part of the Notesnook project (https://notesnook.com/)

Copyright (C) 2023 Streetwriters (Private) Limited

This program is free software: you can redistribute it and/or modify
it under the terms of the GNU General Public License as published by
the Free Software Foundation, either version 3 of the License, or
(at your option) any later version.

This program is distributed in the hope that it will be useful,
but WITHOUT ANY WARRANTY; without even the implied warranty of
MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
GNU General Public License for more details.

You should have received a copy of the GNU General Public License
along with this program.  If not, see <http://www.gnu.org/licenses/>.
*/

import snarkdown from "snarkdown";

function addAttributes(
  html: string,
  tag: keyof HTMLElementTagNameMap,
  attributes: Record<string, string>
) {
  const temp = document.createElement("div");
  temp.innerHTML = html;
  const elements = temp.querySelectorAll(tag);
  elements.forEach((element) => {
    Object.entries(attributes).forEach(([key, value]) => {
      element.setAttribute(key, value);
    });
  });
  return temp.innerHTML;
}

// snarkdown passes raw HTML through, and note titles reach this through
// confirm/password dialogs and the command palette, where the result is
// injected with dangerouslySetInnerHTML. Keep only inert formatting tags
// and safe link targets; everything else becomes plain text structure.
const ALLOWED_TAGS = new Set([
  "a", "b", "strong", "i", "em", "code", "pre", "br", "p",
  "ul", "ol", "li", "blockquote", "span", "del", "s", "u",
  "h1", "h2", "h3", "h4", "h5", "h6"
]);

function sanitizeHtml(html: string) {
  const temp = document.createElement("div");
  temp.innerHTML = html;
  temp.querySelectorAll("*").forEach((element) => {
    const tag = element.tagName.toLowerCase();
    if (!ALLOWED_TAGS.has(tag)) {
      element.replaceWith(...Array.from(element.childNodes));
      return;
    }
    Array.from(element.attributes).forEach((attribute) => {
      const name = attribute.name.toLowerCase();
      if (tag === "a" && name === "href") {
        const probe = attribute.value.replace(/[\u0000-\u0020\u007f]+/g, "").toLowerCase();
        if (!/^(https?:|mailto:|tel:|#|\/)/.test(probe) || probe.startsWith("//")) {
          element.removeAttribute(attribute.name);
        }
        return;
      }
      element.removeAttribute(attribute.name);
    });
  });
  return temp.innerHTML;
}

export function mdToHtml(markdown: string) {
  return addAttributes(sanitizeHtml(snarkdown(markdown)), "a", {
    target: "_blank",
    rel: "noopener noreferrer"
  });
}
