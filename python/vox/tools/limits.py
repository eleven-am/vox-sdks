"""Enforce hand-written source limits in addition to Ruff's branch checks."""

import ast
from pathlib import Path

_BRANCHES = (ast.If, ast.For, ast.While, ast.AsyncFor, ast.ExceptHandler, ast.Match)


def _inspect(node, depth):
    score = 0
    for child in ast.iter_child_nodes(node):
        level = depth
        if isinstance(child, _BRANCHES):
            if isinstance(node, ast.If) and child in node.orelse:
                level -= 1
            score += level + 1
            level += 1
        if isinstance(child, ast.BoolOp):
            score += 1
        if level > 3:
            raise ValueError(f"nesting exceeds 3 at line {child.lineno}")
        score += _inspect(child, level)
    return score


def check(path):
    """Reject oversized files and functions and deeply nested control flow."""
    text = path.read_text()
    if len(text.splitlines()) > 500:
        raise ValueError(f"{path} exceeds 500 lines")
    for node in ast.walk(ast.parse(text)):
        if not isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
            continue
        score = _inspect(node, 0)
        if node.end_lineno - node.lineno + 1 > 100 or score > 15:
            raise ValueError(
                f"{path}:{node.lineno} {node.name} length {node.end_lineno - node.lineno + 1}, complexity {score}"
            )


for source in [
    *Path("src").rglob("*.py"),
    *Path("tests").glob("*.py"),
    Path("examples/live_check"),
    Path("examples/fake_check.py"),
]:
    if not source.name.startswith("vox_pb2"):
        check(source)


def _symbols(tree):
    for node in ast.walk(tree):
        if isinstance(
            node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)
        ) and not node.name.endswith("_"):
            yield node.name
        if (
            isinstance(node, ast.Attribute)
            and isinstance(node.ctx, ast.Store)
            and isinstance(node.value, ast.Name)
            and node.value.id == "self"
        ):
            yield node.attr


def _references(tree):
    for node in ast.walk(tree):
        if isinstance(node, ast.Name) and isinstance(node.ctx, ast.Load):
            yield node.id
        if isinstance(node, ast.Attribute) and isinstance(node.ctx, ast.Load):
            yield node.attr
        if isinstance(node, ast.alias):
            yield node.name


def unused_symbols():
    """Find unreferenced declarations and assigned fields outside the public API."""
    declared = set()
    used = set()
    exports = ast.parse(Path("src/eleven_vox/__init__.py").read_text())
    public = {n.value for n in ast.walk(exports) if isinstance(n, ast.Constant)}
    for path in Path("src").rglob("*.py"):
        if path.name.startswith("vox_pb2"):
            continue
        tree = ast.parse(path.read_text())
        declared.update(_symbols(tree))
        used.update(_references(tree))
        classes = [cls for cls in tree.body if isinstance(cls, ast.ClassDef)]
        public.update(
            base.id
            for cls in classes
            if cls.name in public
            for base in cls.bases
            if isinstance(base, ast.Name)
        )
        for cls in classes:
            if isinstance(cls, ast.ClassDef) and cls.name in public:
                used.update(name for name in _symbols(cls) if not name.startswith("_"))
    return declared - used - public


if unused := unused_symbols():
    raise ValueError(f"Unused declarations: {sorted(unused)}")
