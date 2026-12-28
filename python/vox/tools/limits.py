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
