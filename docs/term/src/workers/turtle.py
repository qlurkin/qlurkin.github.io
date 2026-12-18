"""turtle graphics for WebTerm.

Python's own turtle module needs tkinter, which does not exist in a browser.
This one offers the same functions (forward, left, circle, color, begin_fill,
write, Screen, Turtle...), draws in a window over the terminal (see
src/turtle.js), and animates each move at the turtle's speed, with the timing
of CPython's turtle.

The geometry is computed here; the page only draws. A command that takes time
on the screen (a move or a turn at speed 1..10) waits until the page has
animated it, so the program and the drawing stay together; the others are sent
without waiting.

Not available: keyboard and mouse events (onkey, onclick...), undo, bgpic,
setworldcoordinates. ontimer works within done()/mainloop().
"""
import json
import math
import sys

import webterm  # functions of the page (see python-worker.js)

__all__ = [
    'Turtle', 'RawTurtle', 'Pen', 'RawPen', 'Screen', 'TurtleScreen', 'Terminator', 'TurtleGraphicsError',
    'Vec2D', 'done', 'mainloop', 'exitonclick', 'bye', 'bgcolor', 'title', 'setup', 'screensize', 'tracer',
    'update', 'delay', 'colormode', 'clearscreen', 'resetscreen', 'window_width', 'window_height',
    'textinput', 'numinput', 'turtles', 'mode', 'register_shape', 'addshape', 'getshapes', 'listen',
    'onkey', 'onkeypress', 'onkeyrelease', 'onscreenclick', 'ontimer',
]


class Terminator(Exception):
    """Raised when the turtle window was closed while the program draws."""


class TurtleGraphicsError(Exception):
    pass


class Vec2D(tuple):
    """A 2D vector, like turtle.Vec2D: position() returns one."""
    def __new__(cls, x, y):
        return tuple.__new__(cls, (x, y))

    def __add__(self, other): return Vec2D(self[0] + other[0], self[1] + other[1])
    def __sub__(self, other): return Vec2D(self[0] - other[0], self[1] - other[1])
    def __mul__(self, other):
        if isinstance(other, Vec2D):
            return self[0] * other[0] + self[1] * other[1]
        return Vec2D(self[0] * other, self[1] * other)
    __rmul__ = __mul__
    def __neg__(self): return Vec2D(-self[0], -self[1])
    def __abs__(self): return math.hypot(*self)
    def __repr__(self): return '(%.2f,%.2f)' % self


_warned = set()


def _unsupported(name):
    if name not in _warned:
        _warned.add(name)
        print(f'turtle: {name}() is not available in WebTerm (no keyboard or mouse events)', file=sys.stderr)


def _css(color, colormode):
    """A turtle color (name, '#rrggbb' or (r, g, b)) as a CSS color."""
    if isinstance(color, str):
        c = color.strip()
        return c if c.startswith('#') else c.replace(' ', '').lower()
    try:
        r, g, b = color
        if colormode == 1.0:
            r, g, b = r * 255, g * 255, b * 255
        if not all(0 <= v <= 255 for v in (r, g, b)):
            raise ValueError
        return '#%02x%02x%02x' % (round(r), round(g), round(b))
    except (TypeError, ValueError):
        raise TurtleGraphicsError(f'bad color sequence: {color!r}') from None


def _color_arg(args):
    """pencolor('red'), pencolor((1, 0, 0)) and pencolor(1, 0, 0) all give one color."""
    return args[0] if len(args) == 1 else tuple(args)


# ---------------------------------------------------------------- the screen

class _Screen:
    def __init__(self):
        self._width, self._height = 640, 480
        self._bg = 'white'
        self._title = 'Python Turtle Graphics'
        self._tracing = 1
        self._delay = 10
        self._colormode = 1.0
        self._mode = 'standard'
        self._turtles = []
        self._shapes = ['arrow', 'blank', 'circle', 'classic', 'square', 'triangle', 'turtle']
        self._timers = []
        self._open = False
        self._next = 0

    # -- talking to the page
    def _post(self, cmd):
        self._ensure()
        webterm.turtle_post(json.dumps(cmd))

    def _call(self, cmd):
        self._ensure()
        answer = json.loads(webterm.turtle_call(json.dumps(cmd)))
        if answer.get('closed'):
            self._open = False
            raise Terminator('the turtle window was closed')
        return answer

    def _ensure(self):
        if not self._open:
            self._open = True
            webterm.turtle_post(json.dumps({'op': 'open', 'width': self._width, 'height': self._height,
                                            'title': self._title, 'bg': _css(self._bg, self._colormode)}))
            for t in self._turtles:
                t._sprite()

    def _id(self):
        self._next += 1
        return self._next

    # -- settings
    def bgcolor(self, *args):
        if not args:
            return self._bg
        self._bg = _color_arg(args)
        self._post({'op': 'bg', 'color': _css(self._bg, self._colormode)})

    def title(self, text):
        self._title = str(text)
        self._post({'op': 'title', 'text': self._title})

    def setup(self, width=0.5, height=0.75, startx=None, starty=None):
        size = self._call({'op': 'setup', 'width': width, 'height': height})
        self._width, self._height = size['width'], size['height']

    def screensize(self, canvwidth=None, canvheight=None, bg=None):
        if canvwidth is None and canvheight is None and bg is None:
            return self._width, self._height
        if bg is not None:
            self.bgcolor(bg)
        if canvwidth is not None or canvheight is not None:
            self.setup(canvwidth or self._width, canvheight or self._height)

    def window_width(self): return self._width
    def window_height(self): return self._height

    def tracer(self, n=None, delay=None):
        if n is None:
            return self._tracing
        self._tracing = int(n)
        if delay is not None:
            self._delay = int(delay)
        self._post({'op': 'tracer', 'on': self._tracing > 0})

    def update(self):
        self._post({'op': 'update'})

    def delay(self, delay=None):
        if delay is None:
            return self._delay
        self._delay = int(delay)

    def colormode(self, cmode=None):
        if cmode is None:
            return self._colormode
        if cmode not in (1.0, 255):
            raise TurtleGraphicsError('colormode must be 1.0 or 255')
        self._colormode = 1.0 if cmode == 1.0 else 255

    def mode(self, mode=None):
        if mode is None:
            return self._mode
        if mode not in ('standard', 'logo'):
            _unsupported(f"mode('{mode}')")
            return
        self._mode = mode
        for t in self._turtles:
            t.reset()

    def turtles(self):
        return list(self._turtles)

    def register_shape(self, name, shape=None):
        if shape is None:
            _unsupported('register_shape with an image')
            return
        self._post({'op': 'shape', 'name': name, 'points': [list(p) for p in shape]})
        if name not in self._shapes:
            self._shapes.append(name)
    addshape = register_shape

    def getshapes(self):
        return sorted(self._shapes)

    def clear(self):
        for t in self._turtles:
            t._visible = False
            t._sprite()
        self._turtles = []
        self._post({'op': 'clear'})
    clearscreen = clear

    def reset(self):
        for t in self._turtles:
            t.reset()
    resetscreen = reset

    # -- the end
    def mainloop(self):
        self.update()
        while self._timers:  # ontimer(): run the timers in time order
            self._timers.sort(key=lambda t: t[0])
            due, fun = self._timers.pop(0)
            self._call({'op': 'sleep', 'until': due})
            fun()
        self._call({'op': 'wait'})
    done = mainloop

    def exitonclick(self):
        self.update()
        try:
            self._call({'op': 'click'})
        except Terminator:
            pass
        self._open = False
        _forget()

    def bye(self):
        if self._open:
            webterm.turtle_post(json.dumps({'op': 'close'}))
        self._open = False
        _forget()

    # -- input in the terminal (there are no dialog boxes)
    def textinput(self, title, prompt):
        try:
            return input(f'{prompt} ')
        except EOFError:
            return None

    def numinput(self, title, prompt, default=None, minval=None, maxval=None):
        while True:
            text = self.textinput(title, prompt + (f' [{default}]' if default is not None else ''))
            if text is None:
                return None
            if not text.strip() and default is not None:
                return float(default)
            try:
                value = float(text)
            except ValueError:
                print('please type a number', file=sys.stderr)
                continue
            if (minval is not None and value < minval) or (maxval is not None and value > maxval):
                print(f'the number must be between {minval} and {maxval}', file=sys.stderr)
                continue
            return value

    # -- events: only timers
    def ontimer(self, fun, t=0):
        now = self._call({'op': 'now'})['now']
        self._timers.append((now + t, fun))

    def listen(self, xdummy=None, ydummy=None): pass
    def onkey(self, fun, key): _unsupported('onkey')
    onkeyrelease = onkey
    def onkeypress(self, fun, key=None): _unsupported('onkeypress')
    def onclick(self, fun, btn=1, add=None): _unsupported('onclick')
    onscreenclick = onclick
    def bgpic(self, picname=None): _unsupported('bgpic')
    def setworldcoordinates(self, *args): _unsupported('setworldcoordinates')
    def getcanvas(self): return None


_screen = None
_pen = None


def Screen():
    global _screen
    if _screen is None:
        _screen = _Screen()
    return _screen


TurtleScreen = _Screen


def _forget():
    """A new screen and turtle next time (after bye(), or for the next program)."""
    global _screen, _pen
    _screen = _pen = None


def _webterm_reset():
    """Called at the end of each program run (see python-worker.js)."""
    if _screen is not None and _screen._open:
        try:
            webterm.turtle_post(json.dumps({'op': 'update'}))
        except Exception:
            pass
    _forget()


# ---------------------------------------------------------------- turtles

_SPEEDS = {'fastest': 0, 'fast': 10, 'normal': 6, 'slow': 3, 'slowest': 1}


class Turtle:
    def __init__(self, shape='classic', undobuffersize=None, visible=True):
        self.screen = Screen()
        self.screen._turtles.append(self)
        self._id = self.screen._id()
        self._shape = shape
        self._visible = visible
        self._init_state()
        self._sprite()

    def _init_state(self):
        self._x = self._y = 0.0
        self._angle = 0.0 if self.screen._mode == 'standard' else 90.0  # degrees, counterclockwise from east
        self._down = True
        self._width = 1
        self._pencolor = 'black'
        self._fillcolor = 'black'
        self._speed = 3
        self._stretch = (1.0, 1.0, 1)
        self._fill = None
        self._fullcircle = 360.0

    # -- talking to the page
    def _css(self, color):
        return _css(color, self.screen._colormode)

    def _sprite(self):
        self.screen._post({'op': 'turtle', 'id': self._id, 'x': self._x, 'y': self._y, 'heading': self._angle,
                           'visible': self._visible, 'shape': self._shape, 'pen': self._css(self._pencolor),
                           'fill': self._css(self._fillcolor), 'stretch': self._stretch})

    def _send(self, cmd, ms):
        """Send a command; if it takes time on the screen, wait until it is drawn."""
        if ms > 0 and self.screen._tracing:
            cmd['dur'] = ms
            self.screen._call(cmd)
        else:
            self.screen._post(cmd)

    def _move_ms(self, distance):
        # CPython's turtle moves in hops of 3 * 1.1**speed * speed pixels, one per delay
        if self._speed == 0:
            return 0
        return (1 + int(distance / (3 * 1.1 ** self._speed * self._speed))) * self.screen._delay

    def _turn_ms(self, degrees):
        if self._speed == 0 or not self._visible:
            return 0
        return (1 + int(abs(degrees) / (3.0 * self._speed))) * self.screen._delay

    def _goto(self, x, y, draw=True):
        x0, y0 = self._x, self._y
        self._x, self._y = float(x), float(y)
        if self._fill is not None:
            self._fill.append([self._x, self._y])
        self._send({'op': 'line', 'id': self._id, 'x0': x0, 'y0': y0, 'x1': self._x, 'y1': self._y,
                    'heading': self._angle, 'color': self._css(self._pencolor) if self._down and draw else None,
                    'width': self._width}, self._move_ms(math.hypot(self._x - x0, self._y - y0)))

    def _rotate(self, degrees, animate=True):
        old = self._angle
        self._angle = (self._angle + degrees) % 360.0
        self._send({'op': 'turn', 'id': self._id, 'from': old, 'to': old + degrees},
                   self._turn_ms(degrees) if animate else 0)

    def _deg(self, angle):
        """An angle in the current unit (degrees(), radians()) in degrees."""
        return angle * 360.0 / self._fullcircle

    # -- moving
    def forward(self, distance):
        a = math.radians(self._angle)
        self._goto(self._x + distance * math.cos(a), self._y + distance * math.sin(a))
    fd = forward

    def backward(self, distance):
        self.forward(-distance)
    back = bk = backward

    def left(self, angle):
        self._rotate(self._deg(angle))
    lt = left

    def right(self, angle):
        self._rotate(-self._deg(angle))
    rt = right

    def goto(self, x, y=None):
        if y is None:
            x, y = x
        self._goto(x, y)
    setpos = setposition = goto

    def teleport(self, x=None, y=None, *, fill_gap=False):
        self._x = self._x if x is None else float(x)
        self._y = self._y if y is None else float(y)
        self._send({'op': 'line', 'id': self._id, 'x0': self._x, 'y0': self._y, 'x1': self._x, 'y1': self._y,
                    'heading': self._angle, 'color': None, 'width': self._width}, 0)

    def setx(self, x): self._goto(x, self._y)
    def sety(self, y): self._goto(self._x, y)

    def setheading(self, to_angle):
        to = self._deg(to_angle)
        if self.screen._mode == 'logo':
            to = 90.0 - to
        diff = (to - self._angle + 180.0) % 360.0 - 180.0  # the short way round
        self._rotate(diff)
    seth = setheading

    def home(self):
        self.goto(0, 0)
        self.setheading(0)

    def circle(self, radius, extent=None, steps=None):
        # CPython's algorithm: a polygon of `steps` sides
        extent = self._fullcircle if extent is None else extent
        extent = self._deg(extent)
        if steps is None:
            steps = 1 + int(min(11 + abs(radius) / 6.0, 59.0) * abs(extent) / 360.0)
        w = extent / steps
        w2 = 0.5 * w
        length = 2.0 * radius * math.sin(math.radians(w2))
        if radius < 0:
            length, w, w2 = -length, -w, -w2
        self._rotate(w2, animate=False)
        for _ in range(steps):
            self.forward(length)
            self._rotate(w, animate=False)
        self._rotate(-w2, animate=False)

    # -- where am I?
    def position(self): return Vec2D(self._x, self._y)
    pos = position
    def xcor(self): return self._x
    def ycor(self): return self._y

    def heading(self):
        a = self._angle if self.screen._mode == 'standard' else (90.0 - self._angle) % 360.0
        return a * self._fullcircle / 360.0

    def towards(self, x, y=None):
        if y is None:
            x, y = x
        a = math.degrees(math.atan2(y - self._y, x - self._x)) % 360.0
        if self.screen._mode == 'logo':
            a = (90.0 - a) % 360.0
        return a * self._fullcircle / 360.0

    def distance(self, x, y=None):
        if y is None:
            x, y = x
        return math.hypot(x - self._x, y - self._y)

    def degrees(self, fullcircle=360.0): self._fullcircle = float(fullcircle)
    def radians(self): self._fullcircle = 2 * math.pi

    # -- the pen
    def pendown(self): self._down = True
    pd = down = pendown
    def penup(self): self._down = False
    pu = up = penup
    def isdown(self): return self._down

    def pensize(self, width=None):
        if width is None:
            return self._width
        self._width = width
    width = pensize

    def speed(self, speed=None):
        if speed is None:
            return self._speed
        speed = _SPEEDS.get(speed, speed)
        self._speed = 0 if not 0.5 <= speed <= 10.5 else int(round(speed))

    def pencolor(self, *args):
        if not args:
            return self._pencolor
        self._pencolor = _color_arg(args)
        self._css(self._pencolor)  # check it
        self._sprite()

    def fillcolor(self, *args):
        if not args:
            return self._fillcolor
        self._fillcolor = _color_arg(args)
        self._css(self._fillcolor)
        self._sprite()

    def color(self, *args):
        if not args:
            return self._pencolor, self._fillcolor
        if len(args) == 1:
            self._pencolor = self._fillcolor = args[0]
        elif len(args) == 2:
            self._pencolor, self._fillcolor = args
        else:
            self._pencolor = self._fillcolor = tuple(args)
        self._css(self._pencolor), self._css(self._fillcolor)
        self._sprite()

    def pen(self, pen=None, **pendict):
        if pen is None and not pendict:
            return {'shown': self._visible, 'pendown': self._down, 'pencolor': self._pencolor,
                    'fillcolor': self._fillcolor, 'pensize': self._width, 'speed': self._speed}
        for k, v in {**(pen or {}), **pendict}.items():
            {'shown': lambda v: self.showturtle() if v else self.hideturtle(),
             'pendown': lambda v: self.pendown() if v else self.penup(),
             'pencolor': self.pencolor, 'fillcolor': self.fillcolor,
             'pensize': self.pensize, 'speed': self.speed}.get(k, lambda v: None)(v)

    # -- filling
    def filling(self): return self._fill is not None

    def begin_fill(self):
        self._fill = [[self._x, self._y]]
        self.screen._post({'op': 'begin_fill', 'id': self._id})

    def end_fill(self):
        if self._fill is None:
            return
        points, self._fill = self._fill, None
        self.screen._post({'op': 'end_fill', 'id': self._id, 'points': points, 'color': self._css(self._fillcolor)})

    # -- drawing things
    def dot(self, size=None, *color):
        if size is None:
            size = max(self._width + 4, 2 * self._width)
        elif not isinstance(size, (int, float)):
            color, size = (size, *color), max(self._width + 4, 2 * self._width)
        c = self._css(_color_arg(color)) if color else self._css(self._pencolor)
        self.screen._post({'op': 'dot', 'id': self._id, 'x': self._x, 'y': self._y, 'size': size, 'color': c})

    def write(self, arg, move=False, align='left', font=('Arial', 8, 'normal')):
        family, size, *style = (list(font) + ['normal'])[:3]
        css = f"{'' if style[0] == 'normal' else style[0]} {size}pt {family}, sans-serif".strip()
        self.screen._post({'op': 'text', 'id': self._id, 'x': self._x, 'y': self._y, 'text': str(arg),
                           'align': align, 'font': css, 'color': self._css(self._pencolor)})

    def stamp(self):
        sid = self.screen._id()
        self.screen._post({'op': 'stamp', 'id': self._id, 'stamp': sid})
        return sid

    def clearstamp(self, stampid):
        self.screen._post({'op': 'clearstamp', 'stamp': stampid})

    def clearstamps(self, n=None):
        self.screen._post({'op': 'clearstamps', 'id': self._id, 'n': n})

    def clear(self):
        self.screen._post({'op': 'clear', 'id': self._id})

    def reset(self):
        self.clear()
        self._init_state()
        self._sprite()

    # -- how it looks
    def hideturtle(self): self._visible = False; self._sprite()
    ht = hideturtle
    def showturtle(self): self._visible = True; self._sprite()
    st = showturtle
    def isvisible(self): return self._visible

    def shape(self, name=None):
        if name is None:
            return self._shape
        if name not in self.screen._shapes:
            raise TurtleGraphicsError(f'There is no shape named {name}')
        self._shape = name
        self._sprite()

    def shapesize(self, stretch_wid=None, stretch_len=None, outline=None):
        if stretch_wid is None and stretch_len is None and outline is None:
            return self._stretch
        wid, length, out = self._stretch
        if stretch_wid is not None:
            wid = stretch_wid
            length = stretch_wid if stretch_len is None else stretch_len
        elif stretch_len is not None:
            length = stretch_len
        self._stretch = (wid, length, out if outline is None else outline)
        self._sprite()
    turtlesize = shapesize

    # -- others
    def getscreen(self): return self.screen
    def getturtle(self): return self
    getpen = getturtle

    def clone(self):
        t = Turtle(self._shape, visible=self._visible)
        for k in ('_x', '_y', '_angle', '_down', '_width', '_pencolor', '_fillcolor', '_speed', '_stretch', '_fullcircle'):
            setattr(t, k, getattr(self, k))
        t._sprite()
        return t

    def undo(self): _unsupported('undo')
    def setundobuffer(self, size): pass
    def undobufferentries(self): return 0
    def onclick(self, fun, btn=1, add=None): _unsupported('onclick')
    onrelease = ondrag = onclick
    def tilt(self, angle): _unsupported('tilt')
    def settiltangle(self, angle): _unsupported('settiltangle')


RawTurtle = Pen = RawPen = Turtle


def _getpen():
    global _pen
    if _pen is None:
        _pen = Turtle()
    return _pen


# ---------------------------------------------------------------- the functions: turtle.forward(100)...

_TURTLE_METHODS = [
    'forward', 'fd', 'backward', 'back', 'bk', 'left', 'lt', 'right', 'rt', 'goto', 'setpos', 'setposition',
    'teleport', 'setx', 'sety', 'setheading', 'seth', 'home', 'circle', 'position', 'pos', 'xcor', 'ycor',
    'heading', 'towards', 'distance', 'degrees', 'radians', 'pendown', 'pd', 'down', 'penup', 'pu', 'up',
    'isdown', 'pensize', 'width', 'speed', 'pencolor', 'fillcolor', 'color', 'pen', 'filling', 'begin_fill',
    'end_fill', 'dot', 'write', 'stamp', 'clearstamp', 'clearstamps', 'clear', 'reset', 'hideturtle', 'ht',
    'showturtle', 'st', 'isvisible', 'shape', 'shapesize', 'turtlesize', 'getscreen', 'getturtle', 'getpen',
    'clone', 'undo', 'setundobuffer', 'undobufferentries', 'onclick', 'onrelease', 'ondrag', 'tilt',
    'settiltangle',
]
_SCREEN_METHODS = [
    'bgcolor', 'title', 'setup', 'screensize', 'window_width', 'window_height', 'tracer', 'update', 'delay',
    'colormode', 'mode', 'turtles', 'register_shape', 'addshape', 'getshapes', 'clearscreen', 'resetscreen',
    'mainloop', 'done', 'exitonclick', 'bye', 'textinput', 'numinput', 'ontimer', 'listen', 'onkey',
    'onkeyrelease', 'onkeypress', 'onscreenclick', 'bgpic', 'setworldcoordinates', 'getcanvas',
]


def _make(name, owner):
    def function(*args, **kwargs):
        return getattr(owner(), name)(*args, **kwargs)
    function.__name__ = name
    function.__doc__ = getattr(Turtle if owner is _getpen else _Screen, name).__doc__
    return function


for _name in _TURTLE_METHODS:
    globals()[_name] = _make(_name, _getpen)
for _name in _SCREEN_METHODS:
    if _name not in ('clearscreen', 'resetscreen'):
        globals()[_name] = _make(_name, Screen)
clearscreen = _make('clear', Screen)
resetscreen = _make('reset', Screen)
getturtle = getpen = _getpen
__all__ += [n for n in _TURTLE_METHODS if n not in __all__] + ['getturtle', 'getpen']
