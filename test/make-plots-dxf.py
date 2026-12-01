"""Generates public/samples/plots-test.dxf for the Plots feature tests.

One big closed plot boundary (metres, area 22,800 m2), plus an open polyline
and lines that must NOT be listed as plots.
Run: pip install ezdxf && python test/make-plots-dxf.py
"""
from pathlib import Path
import ezdxf

doc = ezdxf.new("R2010", units=6)  # 6 = metres
doc.layers.add("PLOT_BOUNDARY", color=3)
doc.layers.add("ROADS", color=8)
msp = doc.modelspace()
msp.add_lwpolyline([(0, 0), (200, 0), (200, 80), (140, 120), (0, 120)], close=True, dxfattribs={"layer": "PLOT_BOUNDARY"})
msp.add_lwpolyline([(-10, -5), (210, -5), (210, 125)], dxfattribs={"layer": "ROADS"})
msp.add_line((-10, -8), (210, -8), dxfattribs={"layer": "ROADS"})
msp.add_line((100, 0), (100, 120))
doc.saveas(Path(__file__).resolve().parent.parent / "public" / "samples" / "plots-test.dxf")
print("wrote plots-test.dxf")
