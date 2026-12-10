"""Record how MCP Atlassian converts task descriptions, before and after 0.24.10.

The plugin writes task descriptions to Jira as Markdown, which MCP Atlassian
converts to wiki markup (Server/DC) or ADF (Cloud), and reads them back
converted to text. This records, for each description in descriptions.json:

- what the old image (0.23.1, the :latest many Docker caches still hold)
  wrote to Jira and read back from it;
- what 0.24.10 reads back from that same stored content;
- what 0.24.10 reads back after writing that read-back text again (a push);
- what 0.24.10 reads back after writing the description itself (a push of
  the task after the upgrade), and after writing that read-back text again.

Run from the repository root (no Jira needed):

  docker run --rm -v "$PWD/test/fixtures/mcp-roundtrip:/w" --entrypoint python \
    ghcr.io/sooperset/mcp-atlassian@sha256:5b7c9b64d4eb3210cab74be8bf3e6aeea9ed14f3042dc59ba5c5287bd4dbe466 \
    -I /w/generate.py write 0.23.1
  docker run --rm -v "$PWD/test/fixtures/mcp-roundtrip:/w" --entrypoint python \
    ghcr.io/sooperset/mcp-atlassian:0.24.10 -I /w/generate.py read 0.24.10

The first writes /w/old-writes.json (not committed), the second
/w/roundtrip-0.24.10.json, which src/utils/mcp-roundtrip.test.ts,
src/utils/description-key.test.ts and
src/commands/reader-upgrade-sync.test.ts check: readBefore and readAfter
are the old and new reader's readings of the same stored, unedited content.
Delete old-writes.json afterwards. descriptions.json holds a Markdown table,
inline code with braces, a malformed `**Label*` bullet, loose and nested
lists and snake_case identifiers, whose formatting the readers change.

The Cloud side records adf_to_text (what jira_search, on REST v3, returns).
jira_get_issue reads Jira Cloud through REST v2, where Jira itself renders
the stored ADF as wiki markup before clean_jira_text converts it; that
rendering needs a live Jira, so it is not recorded here. The Server side
runs the same clean_jira_text on wiki markup.

Acceptance criteria are recorded separately, from criteria.json (each a
description as push writes it, criteria as `- [x]`/`- [ ]` task items):

  docker run --rm -v "$PWD/test/fixtures/mcp-roundtrip:/w" --entrypoint python \
    ghcr.io/sooperset/mcp-atlassian:0.24.10 -I /w/generate.py criteria 0.24.10

This writes /w/criteria-0.24.10.json, which the acceptance-criteria*.test.ts
files in src/commands check: for each side, what is stored, what is read
back, and what is read back after that read is pushed again.

Jira Cloud's REST v2 rendering of task items is recorded from
criteria-wiki.json: wiki markup as Atlassian's ADF-to-wiki encoder
(@atlaskit/editor-wikimarkup-transformer, encoder/nodes/taskItem) writes a
task list, a DONE item as strikethrough (`* -text-`) and a TODO item as a
bullet (`* text`). The wiki is written by hand from that encoder's source,
since only a live Jira renders it; the readings are MCP Atlassian's own:

  for image in \
    ghcr.io/sooperset/mcp-atlassian@sha256:5b7c9b64d4eb3210cab74be8bf3e6aeea9ed14f3042dc59ba5c5287bd4dbe466 \
    ghcr.io/sooperset/mcp-atlassian:0.24.10; do
    docker run --rm -v "$PWD/test/fixtures/mcp-roundtrip:/w" --entrypoint python \
      "$image" -I /w/generate.py wiki-render
  done

This writes /w/criteria-wiki-read.json with each image's reading (0.23.1
reports 0.0.0, recorded as "0.23.1"), which
src/commands/acceptance-criteria-dashes-sync.test.ts and
src/utils/criteria-from-jira.test.ts check.
"""

import importlib.metadata
import json
import sys

from mcp_atlassian.models.jira import adf
from mcp_atlassian.preprocessing.jira import JiraPreprocessor

BASE_URL = "https://example.atlassian.net"
DIR = "/w"
preprocessor = JiraPreprocessor(base_url=BASE_URL)


def to_adf(markdown):
    try:
        return adf.markdown_to_adf(markdown, jira_base_url=BASE_URL)
    except TypeError:
        return adf.markdown_to_adf(markdown)


def write_server(markdown):
    return preprocessor.markdown_to_jira(markdown)


def read_server(wiki):
    return preprocessor.clean_jira_text(wiki)


def read_cloud(document):
    return adf.adf_to_text(document)


def version():
    """The given release (old images report 0.0.0), checked when possible"""
    given = sys.argv[2]
    try:
        installed = importlib.metadata.version("mcp-atlassian")
    except importlib.metadata.PackageNotFoundError:
        installed = "0.0.0"
    if installed not in ("0.0.0", given):
        sys.exit(f"image runs mcp-atlassian {installed}, not {given}")
    return given


def record_criteria():
    with open(f"{DIR}/criteria.json") as f:
        descriptions = json.load(f)
    cases = {}
    for name, markdown in descriptions.items():
        wiki = write_server(markdown)
        server_read = read_server(wiki)
        cloud_read = read_cloud(to_adf(markdown))
        cases[name] = {
            "markdown": markdown,
            "server": {
                "stored": wiki,
                "read": server_read,
                "reread": read_server(write_server(server_read)),
            },
            "cloud": {
                "read": cloud_read,
                "reread": read_cloud(to_adf(cloud_read)),
            },
        }
    with open(f"{DIR}/criteria-{version()}.json", "w") as f:
        json.dump(
            {"version": version(), "cases": cases},
            f,
            indent="\t",
            ensure_ascii=False,
        )
        f.write("\n")


def record_wiki_render():
    with open(f"{DIR}/criteria-wiki.json") as f:
        rendered = json.load(f)
    try:
        installed = importlib.metadata.version("mcp-atlassian")
    except importlib.metadata.PackageNotFoundError:
        installed = "0.0.0"
    release = "0.23.1" if installed == "0.0.0" else installed
    path = f"{DIR}/criteria-wiki-read.json"
    try:
        with open(path) as f:
            recorded = json.load(f)
    except FileNotFoundError:
        recorded = {"cases": {}}
    for name, wiki in rendered.items():
        case = recorded["cases"].setdefault(name, {})
        case["wiki"] = wiki
        case.setdefault("read", {})[release] = read_server(wiki)
    with open(path, "w") as f:
        json.dump(recorded, f, indent="\t", ensure_ascii=False)
        f.write("\n")


def main(mode):
    if mode == "criteria":
        record_criteria()
        return
    if mode == "wiki-render":
        record_wiki_render()
        return
    with open(f"{DIR}/descriptions.json") as f:
        descriptions = json.load(f)
    if mode == "write":
        writes = {}
        for name, markdown in descriptions.items():
            wiki = write_server(markdown)
            document = to_adf(markdown)
            writes[name] = {
                "server": {"stored": wiki, "read": read_server(wiki)},
                "cloud": {"stored": document, "read": read_cloud(document)},
            }
        with open(f"{DIR}/old-writes.json", "w") as f:
            json.dump({"version": version(), "cases": writes}, f, indent=1)
        return

    with open(f"{DIR}/old-writes.json") as f:
        old = json.load(f)
    cases = {}
    for name, markdown in descriptions.items():
        case = {"markdown": markdown}
        for side, write, read in (
            ("server", write_server, read_server),
            ("cloud", to_adf, read_cloud),
        ):
            before = old["cases"][name][side]
            after = read(before["stored"])
            pushed = read(write(markdown))
            case[side] = {
                "readBefore": before["read"],
                "readAfter": after,
                "rereadAfterPush": read(write(after)),
                "readAfterNewPush": pushed,
                "rereadAfterNewPush": read(write(pushed)),
            }
        cases[name] = case
    with open(f"{DIR}/roundtrip-0.24.10.json", "w") as f:
        json.dump(
            {"before": old["version"], "after": version(), "cases": cases},
            f,
            indent="\t",
            ensure_ascii=False,
        )
        f.write("\n")


if __name__ == "__main__":
    main(sys.argv[1])
