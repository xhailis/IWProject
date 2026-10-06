"""
wiki_graph.py -- the Wikipedia link graph: storing it, loading it, finding
topics in it, and measuring how many links apart they are.

This module knows nothing about Flask or the LLM. It takes plain Python
data in (a list of {"title", "value"} topics) and gives plain Python data
back (the subgraph), which is what makes it easy to test on a tiny graph
and easy to reuse from a script.

Two kinds of callers:
  * prepare_graph.py (run once) builds the graph from Kaggle's graph.json
    and calls save_cache() to write it to data/.
  * app.py calls load_graph() and build_subgraph() on every map request.

The cache format is written AND read in this file (save_cache/load_graph),
so the writer and the reader can never drift apart.
"""

import functools
import math
from dataclasses import dataclass
from pathlib import Path

import numpy as np
from scipy import sparse
from scipy.sparse.csgraph import dijkstra

# ---------------------------------------------------------------------------
# Configuration
# ---------------------------------------------------------------------------

# Where prepare_graph.py puts the compact graph. data/ is gitignored: it is
# a build product of a public dataset, not source code.
CACHE_PATH = Path(__file__).resolve().parent / "data" / "wiki_graph_15k.npz"

# Bumped if the cache layout ever changes, so an old file is rebuilt
# instead of being misread.
CACHE_VERSION = 1

# Topics further apart than this (in links) count as "far": no string is
# drawn between them, and they go on the outermost ring of the map.
MAX_HOPS = 5


class GraphNotReady(RuntimeError):
    """The cache file is missing or out of date: prepare_graph.py must run.

    Its own exception type so app.py can tell "not set up yet" (503, with
    instructions) apart from a real bug (500).
    """


# ---------------------------------------------------------------------------
# The loaded graph
# ---------------------------------------------------------------------------

@dataclass(frozen=True)
class WikiGraph:
    """Everything a map request needs, built once per server process.

    titles     : node index -> article title (the dataset's `id` field)
    exact      : title -> node index
    loose      : normalized title -> node index (see normalize_title)
    undirected : N x N sparse adjacency matrix, links in BOTH directions
    """
    titles: list
    exact: dict
    loose: dict
    undirected: sparse.csr_matrix


def normalize_title(title):
    """A forgiving form of a title, for the second matching attempt.

    Wikipedia URLs use underscores ("Rayleigh_scattering") and the LLM may
    capitalize differently ("rayleigh scattering"); both should still find
    the node. casefold() is lower() for every language, not just English.
    The split/join collapses runs of whitespace into single spaces.
    """
    return " ".join(title.replace("_", " ").split()).casefold()


def save_cache(titles, adjacency):
    """Write the graph to CACHE_PATH (called by prepare_graph.py).

    `adjacency` is the DIRECTED link matrix in CSR form. CSR (compressed
    sparse row) stores a graph as two flat integer arrays:
      indices : every link's target, grouped by source node
      indptr  : where each source node's group starts in `indices`
    so node i's outgoing links are indices[indptr[i]:indptr[i+1]]. For
    millions of links that's a few tens of MB, versus gigabytes as Python
    lists of dicts. Only those two arrays need saving: every link has the
    same weight, so there is no data array to keep.

    The graph is stored directed (as the dataset is) even though maps use
    it undirected: direction is information a later feature may want, and
    making it undirected at load time is cheap.
    """
    CACHE_PATH.parent.mkdir(parents=True, exist_ok=True)
    np.savez_compressed(
        CACHE_PATH,
        version=np.array(CACHE_VERSION),
        titles=np.array(titles, dtype=str),     # a fixed-width unicode array, no pickling
        # 32-bit integers: plenty for 15k pages and millions of links, and
        # half the memory of Python's usual 64-bit ones.
        indptr=adjacency.indptr.astype(np.int32),
        indices=adjacency.indices.astype(np.int32),
    )


@functools.cache
def load_graph():
    """Load the cache once, on first use, and keep it for the server's life.

    Why lazily, on the first map request, rather than at import time?
    Flask's debug mode starts the app twice (a watcher process plus the
    real server), so an import-time load would happen twice, and the
    normal chat would have to wait for a graph it doesn't use.

    functools.cache remembers the return value, so later calls are free.
    It does NOT remember exceptions: if the file is missing, the next call
    tries again -- so running prepare_graph.py while the server is up just
    works, no restart needed.
    """
    if not CACHE_PATH.exists():
        raise GraphNotReady(
            "The Wikipedia graph hasn't been prepared yet. In the project "
            "folder, run `python prepare_graph.py` once, then try again."
        )

    # allow_pickle=False: the file only holds plain arrays, and refusing
    # pickles means a tampered cache can't run code when it's loaded.
    with np.load(CACHE_PATH, allow_pickle=False) as data:
        if int(data["version"]) != CACHE_VERSION:
            raise GraphNotReady(
                "The prepared Wikipedia graph is from an older version of the "
                "app. Run `python prepare_graph.py` again, then try again."
            )
        titles = data["titles"].tolist()
        indptr = data["indptr"]
        indices = data["indices"]

    n = len(titles)
    # Rebuild the directed matrix. Every stored link gets weight 1.0
    # (float64, the type scipy's path functions work in, so they don't
    # have to make their own converted copy on every request).
    directed = sparse.csr_matrix(
        (np.ones(len(indices), dtype=np.float64), indices, indptr), shape=(n, n)
    )
    # Undirected = "A links to B" OR "B links to A". maximum() of the matrix
    # and its transpose keeps a 1.0 wherever either direction exists,
    # without double-counting pairs that link both ways.
    undirected = directed.maximum(directed.T).tocsr()

    exact = {title: i for i, title in enumerate(titles)}
    loose = {}
    for i, title in enumerate(titles):
        # setdefault: if two titles normalize the same, the first one wins
        # (the exact lookup still reaches the other).
        loose.setdefault(normalize_title(title), i)

    return WikiGraph(titles=titles, exact=exact, loose=loose, undirected=undirected)


# ---------------------------------------------------------------------------
# Building a map
# ---------------------------------------------------------------------------

def find_node(graph, title):
    """The node index for `title`, or None. Exact match first, then loose."""
    index = graph.exact.get(title)
    if index is None:
        index = graph.loose.get(normalize_title(title))
    return index


def build_subgraph(graph, topics):
    """Turn the LLM's topics into the subgraph the browser draws.

    topics: [{"title": str, "value": number}, ...] -- already validated by
            app.py, highest value first.

    Returns:
        {
          "center":   title of the top topic (or None if nothing matched),
          "maxHops":  MAX_HOPS,
          "nodes":    [{"id": title, "value": v, "hops": h or None}, ...],
          "edges":    [{"source": title, "target": title, "distance": d}, ...],
          "unmatched":[{"title": str, "value": v}, ...]
        }

    `hops` is the distance from the centre topic (0 for the centre itself);
    None means more than MAX_HOPS links away, or not connected at all.
    Edges join every pair of matched topics within MAX_HOPS links.
    Titles in the result are the graph's own spelling, so they work as ids.
    """
    # --- 1. Match each topic to a node -------------------------------------
    # A dict keyed by node index merges topics that land on the same node
    # (e.g. "Light" and "light"): their values add up. Dicts keep insertion
    # order, so the highest-value topic stays first.
    matched = {}
    unmatched = []
    for topic in topics:
        index = find_node(graph, topic["title"])
        if index is None:
            unmatched.append({"title": topic["title"], "value": topic["value"]})
        else:
            matched[index] = matched.get(index, 0) + topic["value"]

    if not matched:
        return {"center": None, "maxHops": MAX_HOPS, "nodes": [], "edges": [],
                "unmatched": unmatched}

    # The centre is the topic with the largest (merged) value. max() returns
    # the first of any ties, i.e. the one the LLM listed first.
    node_ids = list(matched)
    center = max(node_ids, key=lambda i: matched[i])
    # Put the centre first; the rest stay in value order.
    node_ids.remove(center)
    node_ids.insert(0, center)

    # --- 2. Hop distances between every pair of matched topics -------------
    # One shortest-path search from each matched node over the undirected
    # graph. With unweighted=True every link costs 1, so Dijkstra behaves
    # like breadth-first search and the distances are link counts.
    # limit=MAX_HOPS stops each search at that depth: anything further is
    # reported as infinity, which is exactly our "far".
    #
    # directed=True is correct here: `undirected` already has both
    # directions in it, and telling scipy so spares it from symmetrizing
    # the matrix again on every request.
    distances = dijkstra(
        graph.undirected,
        directed=True,
        unweighted=True,
        indices=node_ids,
        limit=MAX_HOPS,
    )
    # Keep only the columns of our own topics: a k x k table where
    # pair[a][b] is the hop count between topic a and topic b.
    pair = distances[:, node_ids]

    # --- 3. Assemble the JSON-ready result ----------------------------------
    def hops(d):
        return int(d) if math.isfinite(d) else None

    nodes = [
        {"id": graph.titles[i], "value": matched[i], "hops": hops(pair[0][a])}
        for a, i in enumerate(node_ids)
    ]

    edges = []
    for a in range(len(node_ids)):
        for b in range(a + 1, len(node_ids)):        # each unordered pair once
            d = hops(pair[a][b])
            if d is not None:
                edges.append({
                    "source": graph.titles[node_ids[a]],
                    "target": graph.titles[node_ids[b]],
                    "distance": d,
                })

    return {
        "center": graph.titles[center],
        "maxHops": MAX_HOPS,
        "nodes": nodes,
        "edges": edges,
        "unmatched": unmatched,
    }
