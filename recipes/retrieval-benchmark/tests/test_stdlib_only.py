"""INV-2: the harness imports only the standard library and its own modules."""

import ast
import sys

from tests.helpers import paths

OWN_MODULES = {"harness"}


def imported_top_level_names(path):
    names = set()
    for node in ast.walk(ast.parse(path.read_text(encoding="utf-8"))):
        if isinstance(node, ast.Import):
            names.update(alias.name.split(".")[0] for alias in node.names)
        elif isinstance(node, ast.ImportFrom) and node.level == 0:
            names.add(node.module.split(".")[0])
    return names


def test_U135_harness_imports_only_the_standard_library_and_its_own_modules():
    sources = sorted((paths.FOLDER / "harness").glob("*.py")) + [paths.FOLDER / "live_run.py"]
    foreign = {
        path.name: sorted(imported_top_level_names(path) - set(sys.stdlib_module_names) - OWN_MODULES)
        for path in sources
    }

    assert {name: found for name, found in foreign.items() if found} == {}
