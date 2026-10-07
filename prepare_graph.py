"""
prepare_graph.py -- one-time setup for the conversation map.

Downloads graph.json from the Kaggle dataset "kutayahin/wikipedia-link-graph-15k"
(about 15 thousand Wikipedia articles and the links between them) and
squeezes it into data/wiki_graph_15k.npz, which the server loads in well
under a second.

Run it once, from the project folder, with the venv active:

    python prepare_graph.py

Why a separate script instead of doing this when the server starts?
graph.json is a few hundred MB of text. Reading it takes a while and, done
naively, several GB of memory; doing that on every server start (twice, in
Flask's debug mode) would make the whole app slow to come up. Converting it
once into compact arrays moves that cost to a step you run once.

Kaggle login: public datasets normally download without one. If kagglehub
asks you to authenticate, create a token on kaggle.com (Settings -> API ->
"Create New Token") and set it in the terminal you run this from:

    export KAGGLE_API_TOKEN=YOUR_KAGGLE_API_TOKEN      # placeholder

Same rule as AI_SANDBOX_KEY: it lives in your shell, never in the project.
"""

import sys
import time
from array import array

import ijson
import kagglehub
import numpy as np
from scipy import sparse

import wiki_graph

# The dataset and the one file we need from it.
DATASET = "kutayahin/wikipedia-link-graph-15k"
GRAPH_FILE = "graph.json"

# Print a progress line every this many links.
PROGRESS_EVERY = 1_000_000


# The function to download the graph is commented out because
# graph.json is now already present in the project folder.

# def download_graph_json():
#     """Fetch graph.json with kagglehub and return its local path.

#     path=GRAPH_FILE downloads only that file, not the whole dataset.
#     kagglehub keeps it in its own cache (~/.cache/kagglehub), so running
#     this script again doesn't download it again.
#     """
#     print(f"Downloading {GRAPH_FILE} from Kaggle ({DATASET})...")
#     try:
#         return kagglehub.dataset_download(DATASET, path=GRAPH_FILE)
#     except Exception as e:
#         # Turn whatever went wrong (no internet, auth, renamed file) into a
#         # short explanation instead of a long traceback.
#         sys.exit(
#             f"Could not download {GRAPH_FILE}: {type(e).__name__}: {e}\n"
#             "If this is a login problem, run\n"
#             "    export KAGGLE_API_TOKEN=YOUR_KAGGLE_API_TOKEN\n"
#             "with your real token, then run this script again."
#         )


def read_titles(path):
    """Pass 1: read every node's id (its article title), in file order.

    ijson is a *streaming* JSON parser: instead of building the whole
    document in memory like json.load(), it walks through the file and
    hands back one item at a time. The prefix "nodes.item" means "each
    element of the top-level `nodes` array". Memory stays flat no matter
    how big the file is.

    The file is read twice (nodes, then edges) so that it doesn't matter
    which of the two arrays comes first in graph.json.
    """
    titles = []
    with open(path, "rb") as f:                     # ijson works on bytes
        for node in ijson.items(f, "nodes.item"):
            title = node.get("id") if isinstance(node, dict) else None
            if isinstance(title, str) and title:
                titles.append(title)
    return titles


def read_links(path, index_of):
    """Pass 2: read every edge as a pair of node indices.

    Titles are turned into integer indices straight away (index_of is a
    title -> index dict), and the integers go into array('i') buffers:
    4 bytes per number instead of a ~70-byte Python string per title. That
    is what keeps millions of links within a modest amount of memory.

    Returns (sources, targets, skipped), where skipped counts links whose
    ends aren't in the node list, and self-links.
    """
    sources, targets = array("i"), array("i")
    skipped = 0
    seen = 0
    with open(path, "rb") as f:
        for edge in ijson.items(f, "edges.item"):
            seen += 1
            if seen % PROGRESS_EVERY == 0:
                print(f"  ...{seen:,} links read", flush=True)

            source = index_of.get(edge.get("source")) if isinstance(edge, dict) else None
            target = index_of.get(edge.get("target")) if isinstance(edge, dict) else None
            # A link to a page outside the 15k, or a page linking to
            # itself, says nothing about how far apart two topics are.
            if source is None or target is None or source == target:
                skipped += 1
                continue
            sources.append(source)
            targets.append(target)
    return sources, targets, skipped


def build_adjacency(n, sources, targets):
    """Turn the link pairs into a de-duplicated CSR matrix (see wiki_graph).

    COO ("coordinate") format is just the (row, col) pairs as given; scipy
    converts it to CSR, and sum_duplicates() merges a link that appears
    twice into one entry. np.frombuffer views the array('i') bytes as a
    numpy array without copying them.
    """
    rows = np.frombuffer(sources, dtype=np.int32)
    cols = np.frombuffer(targets, dtype=np.int32)
    ones = np.ones(len(rows), dtype=np.int8)        # 1 byte each; only presence matters
    matrix = sparse.coo_matrix((ones, (rows, cols)), shape=(n, n)).tocsr()
    matrix.sum_duplicates()
    return matrix


def main():
    started = time.time()
    path = "graph.json"
    print(f"Using {path}")

    print("Reading articles (nodes)...")
    titles = read_titles(path)
    if not titles:
        sys.exit("graph.json has no usable `nodes` (objects with an `id`). "
                 "Has the dataset's format changed?")

    # The same title listed twice would make two nodes for one article:
    # keep the first and drop the rest.
    index_of = {}
    unique_titles = []
    for title in titles:
        if title not in index_of:
            index_of[title] = len(unique_titles)
            unique_titles.append(title)
    print(f"  {len(unique_titles):,} articles")

    print("Reading links (edges)...")
    sources, targets, skipped = read_links(path, index_of)
    adjacency = build_adjacency(len(unique_titles), sources, targets)
    print(f"  {adjacency.nnz:,} distinct links kept "
          f"({skipped:,} skipped: outside the article list, or self-links)")

    wiki_graph.save_cache(unique_titles, adjacency)
    size_mb = wiki_graph.CACHE_PATH.stat().st_size / 1e6
    print(f"Saved {wiki_graph.CACHE_PATH} ({size_mb:.1f} MB) "
          f"in {time.time() - started:.0f}s. You can start the server now.")


# Only run when executed as a script, not when imported.
if __name__ == "__main__":
    main()
