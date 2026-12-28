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


def unused_private_symbols():
    """Report unreferenced private declarations across the SDK's modules."""
    declared = set()
    used = set()
    for path in Path("src").rglob("*.py"):
        if path.name.startswith("vox_pb2"):
            continue
        for node in ast.walk(ast.parse(path.read_text())):
            if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
                if node.name.startswith("_") and not node.name.endswith("_"):
                    declared.add(node.name)
            elif isinstance(node, ast.Name) and isinstance(node.ctx, ast.Load):
                used.add(node.id)
            elif isinstance(node, ast.Attribute):
                used.add(node.attr)
    return declared - used


if unused := unused_private_symbols():
    raise ValueError(f"Unused private declarations: {sorted(unused)}")
