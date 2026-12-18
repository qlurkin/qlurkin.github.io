"""A matplotlib backend for WebTerm: plt.show() opens each figure in a window.

Python runs in a Web Worker, which cannot touch the page, so each figure is
rendered as a PNG image by Agg (matplotlib's usual renderer) and sent to the
page, which shows it in a window over the terminal (see src/wm.js).
Showing figure 1 again (or in the next run) replaces the image in its window.

The python worker installs this file in site-packages and sets
MPLBACKEND=module://webterm_mpl.
"""
import base64
import io
import sys

from matplotlib._pylab_helpers import Gcf
from matplotlib.backend_bases import FigureManagerBase, _Backend
from matplotlib.backends.backend_agg import FigureCanvasAgg

import webterm  # functions of the page (see python-worker.js)


def display(manager):
    figure = manager.canvas.figure
    scale = getattr(sys, '_webterm_dpr', 1)  # more pixels on high-resolution screens
    png = io.BytesIO()
    figure.savefig(png, format='png', dpi=figure.dpi * scale)
    width, height = figure.get_size_inches() * figure.dpi
    src = 'data:image/png;base64,' + base64.b64encode(png.getvalue()).decode('ascii')
    webterm.show_image(manager.get_window_title(), src, int(width), int(height), f'figure-{manager.num}')


class FigureManagerWebterm(FigureManagerBase):
    def show(self):
        display(self)


class FigureCanvasWebterm(FigureCanvasAgg):
    manager_class = FigureManagerWebterm


@_Backend.export
class _BackendWebterm(_Backend):
    FigureCanvas = FigureCanvasWebterm
    FigureManager = FigureManagerWebterm

    @classmethod
    def show(cls, *args, **kwargs):
        # open a window for every figure; the program goes on at once
        # (the figures are then closed: plt.show() again shows only new ones)
        for manager in Gcf.get_all_fig_managers():
            manager.show()
        Gcf.destroy_all()
