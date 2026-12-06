from ursina import *
from pathlib import Path
from direct.actor.Actor import Actor
from panda3d.core import Filename
from panda3d.core import PointLight as PandaPointLight   # raw Panda light so spells can attach/detach their own
import simplepbr
import json
import re
import os

OBSTACLES = []   # (x, z, blocker_radius) terrain registers itself in -- see resolve_collisions()
# Stored as plain (x, z) floats, not a live entity reference, so it stays correct regardless of
# how an obstacle's own node is manipulated after creation -- these things never move once placed.
SKELETONS = []   # every living Skeleton -- spells look through this to find something to hit

def resolve_collisions(entity, radius):
	"""Simple circle-vs-circle collision: push `entity` back out of anything it's overlapping."""
	for ox, oz, obstacle_radius in OBSTACLES:
		dx = entity.x - ox
		dz = entity.z - oz
		min_dist = radius + obstacle_radius
		dist = math.hypot(dx, dz)
		if dist >= min_dist:
			continue
		if dist < 1e-4:                 # exactly overlapping centers -- just pick a direction
			dx, dz, dist = 1, 0, 1e-4
		push = (min_dist - dist) / dist
		entity.x += dx * push
		entity.z += dz * push


def spot_is_clear(x, z, radius, margin=1.5):
	"""Would something of this radius fit at (x, z) with a walkable gap around every neighbor?

	`margin` is the guaranteed free gap left between surfaces -- comfortably more than the
	player's own collision radius, so pockets of terrain can never pack tight enough to wall
	off a path or box the player (or the chest) in."""
	return all(math.hypot(x - ox, z - oz) >= r + radius + margin for ox, oz, r in OBSTACLES)


def find_clear_spot(radius, span, clearing=0, center_x=0, center_z=0, margin=1.5, tries=40):
	"""Random spot inside +/-span of (center_x, center_z), at least `clearing` away from that
	center, that passes spot_is_clear. Returns (x, z), or None if nothing opened up in time --
	callers should just skip placing that piece rather than force it somewhere unsafe."""
	for _ in range(tries):
		x = center_x + random.uniform(-span, span)
		z = center_z + random.uniform(-span, span)
		if clearing and math.hypot(x - center_x, z - center_z) < clearing:
			continue
		if spot_is_clear(x, z, radius, margin):
			return x, z
	return None

#------------------------------------------------------------------
# WIZARD'S GRIMOIRE -- a tiny scripting language for player-authored spells.
#
# Each script is plain text in assets/grimoire.json, one per hotkey. Grammar:
#   name "Spell Name"              sets the spell's display name
#   let x = <expr>                 declares a variable
#   x = <expr>                     reassigns one
#   element <expr>                 sets the element tag used by actions that follow
#   cost <expr>                    optional: mana cost to cast (auto-computed if omitted)
#   projectile range=.. damage=.. persistent=..     fires a bolt
#   aoe radius=.. damage=..                         bursts at the caster's feet
#   apply "status" duration=..                      attaches a status effect to the
#                                                    action immediately before it
#   repeat <expr>:                 loops its indented block
#   if <expr>: / else:             branches on a comparison (e.g. "mana > 10")
#   # comment                      a whole-line comment
#
# `mana` is read-only and reflects the caster's mana at the moment of casting -- scripts
# can branch on it, but the actual mana COST is charged afterward (see auto_spell_cost).
# Adding a new hotkey/script to the JSON (even new element or status names) needs
# no code changes -- unrecognized elements/statuses just fall back to a generic look.
#------------------------------------------------------------------
#
#def transpile_spell(source):
	"""Rewrite grimoire DSL source into equivalent, compilable Python source."""
	out = []
	for raw in source.split('\n'):
		stripped = raw.strip()
		if not stripped or stripped.startswith('#'):
			continue
		indent = raw[:len(raw) - len(raw.lstrip(' '))]
		head, _, remainder = stripped.partition(' ')
		remainder = remainder.strip()

		if head == 'name':
			out.append(f'{indent}name({remainder})')
		elif head == 'let':
			out.append(f'{indent}{remainder}')                          # "x = <expr>" is already valid Python
		elif head == 'element':
			out.append(f'{indent}element({remainder})')
		elif head == 'cost':
			out.append(f'{indent}cost({remainder})')
		elif head in ('projectile', 'aoe'):
			kwargs = ', '.join(re.findall(r'"[^"]*"|\S+', remainder))
			out.append(f'{indent}{head}({kwargs})')
		elif head == 'apply':
			parts = re.findall(r'"[^"]*"|\S+', remainder)
			out.append(f'{indent}apply({", ".join(parts)})')
		elif head == 'repeat':
			count_expr = remainder.rstrip(':').strip()
			out.append(f'{indent}for _ in range({count_expr}):')
		else:
			out.append(raw)                     # if/else/elif and bare assignments are already valid Python
	return '\n'.join(out)


#def load_grimoire(path):
	"""Load + precompile every spell script in the grimoire. Returns {hotkey: {...}}."""
	book = {}
	try:
		with open(path) as f:
			data = json.load(f)
	except (OSError, json.JSONDecodeError) as e:
		print(f'Grimoire: could not load {path}: {e}')
		return book

	for key, source in data.get('scripts', {}).items():
		display_name = key.upper()
		match = re.search(r'^\s*name\s+"([^"]*)"', source, re.MULTILINE)
		if match:
			display_name = match.group(1)
		try:
			code = compile(transpile_spell(source), f'<spell {key}>', 'exec')
		except SyntaxError as e:
			print(f'Grimoire: spell on hotkey "{key}" failed to compile: {e}')
			continue
		book[key] = {'name': display_name, 'code': code, 'source': source}
	return book


def auto_spell_cost(actions):
	"""Default mana cost for a spell that doesn't set one explicitly with `cost`."""
	total = 0
	for action in actions:
		total += action.get('damage', 0) * .5
		total += action.get('range', action.get('radius', 0)) * .3
		if action.get('persistent'):
			total += 2
		if action.get('status'):
			total += 2
	return max(1, round(total))


#def run_spell(code, mana):
	"""Execute one spell's compiled code and return (spell_name, [action, ...], mana_cost)."""
	actions = []
	state = {'name': 'Unnamed Spell', 'element': 'arcane', 'cost': None}

	def _name(n):
		state['name'] = n
	def _element(e):
		state['element'] = e
	def _cost(n):
		state['cost'] = n
	def _projectile(range=5, damage=1, persistent=False):
		actions.append({'type': 'projectile', 'element': state['element'],
			'range': range, 'damage': damage, 'persistent': bool(persistent)})
	def _aoe(radius=3, damage=0):
		actions.append({'type': 'aoe', 'element': state['element'], 'radius': radius, 'damage': damage})
	def _apply(status, duration=1):
		target = actions[-1] if actions else {'type': 'aoe', 'element': state['element'], 'radius': 0, 'damage': 0}
		if not actions:
			actions.append(target)
		target['status'] = status
		target['status_duration'] = duration

	namespace = {
		'name': _name, 'element': _element, 'cost': _cost, 'projectile': _projectile,
		'aoe': _aoe, 'apply': _apply, 'mana': mana, 'true': True, 'false': False,
	}
	try:
		exec(code, namespace)
	except Exception as e:
		print(f'Grimoire: a spell raised {e!r} while casting -- skipping whatever it had left to do')

	mana_cost = state['cost'] if state['cost'] is not None else auto_spell_cost(actions)
	return state['name'], actions, mana_cost

def load_etched_spells():
    """Load precompiled slot spells written by Rust."""
    path = os.environ.get("GRIMOIRE_SPELLS_PATH") or str(Path(__file__).resolve().parent.parent / "etched_spells.json")
    try:
        slots = json.loads(Path(path).read_text()).get("slots", {})
    except (OSError, json.JSONDecodeError):
        return {}

    book = {}
    for key, spell in slots.items():
        if not spell:
            continue
        actions = []
        for fx in spell.get("effects", []):
            kind = fx.get("kind")
            if kind == "projectile":
                actions.append({"type": "projectile", "element": spell["element"], "range": fx["range"], "damage": fx["damage"], "persistent": fx["persistent"]})
            elif kind == "aoe":
                actions.append({"type": "aoe", "element": spell["element"], "radius": fx["radius"], "damage": fx["damage"]})
            elif kind == "status" and actions:
                actions[-1]["status"] = fx["effect"]
                actions[-1]["status_duration"] = fx["duration"]
        book[key] = {"name": spell["name"], "cost": spell["mana_cost"], "actions": actions}
    return book




ELEMENT_COLORS = {
	'frost': color.hex('#8fd9ff'),
	'peppermint': color.hex('#ff5a66'),
	'starlight': color.hex('#f5e6a8'),
}
def element_color(element):
	return ELEMENT_COLORS.get(element, color.hex('#c08bff'))   # unknown element -> generic arcane violet

STATUS_TINTS = {
	'freeze': color.rgba(153, 217, 255, 255),
	'chill': color.rgba(179, 230, 255, 255),
	'burn': color.rgba(255, 140, 77, 255),
}
def status_tint(status):
	return STATUS_TINTS.get(status, color.rgba(217, 179, 255, 255))   # unknown status -> generic lavender flash


def attach_spell_light(entity, tint):
	"""Give a spell effect its own small, local glow. Must be paired with detach_spell_light."""
	light = PandaPointLight('spell_light')
	light.setColor(tint)
	light.setAttenuation((1, 0, .3))        # falls off locally instead of lighting the whole map
	light_path = entity.attachNewNode(light)
	render.setLight(light_path)
	return light_path

def detach_spell_light(light_path):
	if light_path and not light_path.isEmpty():
		render.clearLight(light_path)
		light_path.removeNode()


def cast_aoe(caster, radius, damage, tint, status=None, status_duration=0):
	burst = Entity(model='sphere', color=tint,
		position=caster.world_position + Vec3(0, .8, 0), scale=.4)
	burst_light = attach_spell_light(burst, tint)
	burst.animate_scale(max(radius, .5) * 1.3, duration=.35, curve=curve.out_quad)
	burst.animate('alpha', 0, duration=.4, delay=.05)
	invoke(detach_spell_light, burst_light, delay=.5)
	destroy(burst, delay=.5)

	for skel in SKELETONS:
		if skel.health <= 0 or skel.emerging:
			continue
		if math.hypot(skel.x - caster.x, skel.z - caster.z) <= radius:
			if damage:
				skel.hit(damage)
			if status:
				skel.apply_status(status, status_duration)


def spawn_spell_action(caster, action):
	if caster.dead or caster.won:
		return
	tint = element_color(action['element'])
	if action['type'] == 'projectile':
		SpellProjectile(caster=caster, tint=tint, max_range=action['range'], damage=action['damage'],
			persistent=action['persistent'], status=action.get('status'),
			status_duration=action.get('status_duration', 0))
	else:
		cast_aoe(caster, radius=action.get('radius', 3), damage=action.get('damage', 0), tint=tint,
			status=action.get('status'), status_duration=action.get('status_duration', 0))


class SpellProjectile(Entity):
	SPEED = 14
	HIT_RADIUS = .7

	def __init__(self, caster, tint, max_range, damage, persistent, status=None, status_duration=0, **kwargs):
		super().__init__(model='icosphere', color=tint, scale=.3,
			position=caster.world_position + Vec3(0, .9, 0) + caster.forward * .7,
			**kwargs)
		self.direction = caster.forward.normalized()   # caster.forward is scaled by the caster's own body scale!
		self.max_range = max_range
		self.traveled = 0
		self.damage = damage
		self.persistent = persistent
		self.status = status
		self.status_duration = status_duration
		self.already_hit = set()
		self.light = attach_spell_light(self, tint)
		self.vanishing = False

	def vanish(self):
		if self.vanishing:              # update() can land exactly on both the hit and max-range
			return                      # conditions in the same frame -- only clean up once
		self.vanishing = True
		detach_spell_light(self.light)
		destroy(self)

	def update(self):
		step = self.SPEED * time.dt
		self.position += self.direction * step
		self.traveled += step

		for skel in SKELETONS:
			if skel in self.already_hit or skel.health <= 0 or skel.emerging:
				continue
			if math.hypot(skel.x - self.x, skel.z - self.z) <= self.HIT_RADIUS:
				skel.hit(self.damage)
				if self.status:
					skel.apply_status(self.status, self.status_duration)
				self.already_hit.add(skel)
				if not self.persistent:
					self.vanish()
					return

		if self.traveled >= self.max_range:
			self.vanish()


class WizardHat(Entity):
	"""A tall blue sorcerer's hat -- cosmetic placeholder ahead of the bobcat's magic."""
	def __init__(self, **kwargs):
		super().__init__(model=None, **kwargs)
		cone_blue = color.hex('#2b4fa8')
		brim_blue = color.hex('#1b2f70')
		Entity(parent=self, model=Cylinder(resolution=14, radius=.36, height=.06), color=brim_blue)
		Entity(parent=self, model=Cone(resolution=14, radius=.22, height=.62), color=cone_blue,
			position=(0, .03, 0), rotation=(0, 0, 7))   # slight bent-tip lean, like Mickey's hat


class Bobcat(Entity):
	MAP_RADIUS = 43   # stay inside the mountain border
	MAX_HEALTH = 3
	KILLS_TO_WIN = 10   # skulls, really -- see Chest

	def __init__(self, **kwargs):
		super().__init__(**kwargs)
		self.actor = Actor("assets/bobcat_walk.glb")
		self.actor.reparent_to(self)
		self.state = "none"
		self.sprint = 2.0
		self.actor.setH(180)
		self.scale = (0.5, 0.5, 0.5)
		self.step_sound = Audio("assets/walkingstuff.wav", autoplay=False, loop=True, volume=0.4)
		self.last_step = -1

		head_joint = self.actor.exposeJoint(None, "modelRoot", "head")   # tracks the animated head bone
		self.hat = WizardHat(parent=head_joint, position=(0, .1, 0))

		self.health = self.MAX_HEALTH
		self.invuln = 0
		self.dead = False

		self.mana = 10
		self.MAX_MANA = 50
		self.MANA_REGEN = 1 # per second, passive

		self.kills = 0
		self.won = False

		self.last_cast = ''
		self.last_cast_timer = 0

		self.on_death = None   # optional callbacks the main block hooks screen fades into
		self.on_win = None

		self.actor_state("idle")

	def win(self):
		self.won = True
		if self.on_win:
			self.on_win()

	def cast(self, hotkey):                 # a grimoire hotkey was pressed -- see input() in the main block
		if self.dead or self.won:
			return
		spell = GRIMOIRE.get(hotkey)
		if not spell:
			return
		spell_name, actions, cost = spell['name'], spell['actions'], spell['cost']
		if self.mana < cost:
			self.last_cast = f'{spell_name} -- needs {cost} mana (have {int(self.mana)})'
			self.last_cast_timer = 1.5
			return

		self.mana -= cost
		self.last_cast = f'{spell_name} (-{cost} mana)'
		self.last_cast_timer = 2.0
		for i, action in enumerate(actions):
			invoke(spawn_spell_action, self, action, delay=i * .12)   # stagger a volley instead of all-at-once

	def hit(self):                      # called by a skeleton's attack
		if self.dead or self.invuln > 0:
			return
		self.health -= 1
		self.invuln = 0.6               # brief grace period so one swing can't multi-hit
		Audio("assets/hurtsound.mp3", autoplay=True, auto_destroy=True)
		self.actor.setColorScale(1, .3, .3, 1)
		invoke(self.actor.setColorScale, 1, 1, 1, 1, delay=.15)
		if self.health <= 0:
			self.die()

	def die(self):
		self.dead = True
		self.state = "dead"
		self.step_sound.stop()
		self.actor.stop()                                                   # freeze mid-stride, don't keep looping

		fall_dir = random.choice([-1, 1])
		self.animate('rotation_x', random.uniform(10, 18), duration=.12, curve=curve.out_quad)   # knees buckle
		self.animate('rotation_z', fall_dir * random.uniform(78, 100), duration=.7, delay=.1,
			curve=curve.out_elastic)                                        # flop over loose and boneless
		self.animate_position(self.position + Vec3(0, -.3, 0), duration=.7, delay=.1,
			curve=curve.out_bounce)                                         # settle into the snow

		if self.on_death:
			self.on_death()
	def actor_state(self, new):
		if new == self.state:
			return
		self.state = new
		if self.state == "walk":
			self.step_sound.play()
		else:
			self.step_sound.stop()
		self.actor.loop(new)
	def input_direction(self):
		ix = held_keys['d'] - held_keys['a']
		iz = held_keys['w'] - held_keys['s']
		if not ix and not iz:
			return None
		# camera axes flattened onto the ground = screen-relative movement
		f = Vec3(camera.forward.x, 0, camera.forward.z).normalized()
		r = Vec3(camera.right.x, 0, camera.right.z).normalized()
		return (r * ix + f * iz).normalized()

	def update(self):
		if self.dead or self.won:
			return
		self.invuln = max(0, self.invuln - time.dt)
		self.mana = min(self.MAX_MANA, self.mana + self.MANA_REGEN * time.dt)
		self.last_cast_timer = max(0, self.last_cast_timer - time.dt)

		d = self.input_direction()
		if d is None:
			self.actor_state("idle")
			return

		hurry = self.sprint if held_keys['shift'] else 1
		target_yaw = math.degrees(math.atan2(d.x, d.z))
		diff = (target_yaw - self.rotation_y + 180) % 360 - 180
		self.rotation_y += diff * min(1, 8 * time.dt)

		facing = max(0, math.cos(math.radians(diff)))   # turn first, then stride
		self.position += self.forward * 6 * hurry * facing * self.scale_x * time.dt

		resolve_collisions(self, .4 * self.scale_x)     # can't walk through mountains/rocks/trees

		edge = math.hypot(self.x, self.z)               # soft wall: can't wander past the mountains
		if edge > self.MAP_RADIUS:
			self.x *= self.MAP_RADIUS / edge
			self.z *= self.MAP_RADIUS / edge

		self.actor_state("walk")


		self.actor.setPlayRate(hurry * max(facing, 0.35), "walk")	
class Skeleton(Entity):
	CHASE_RADIUS = 9        # start chasing once the player gets this close
	ATTACK_RANGE = 1.3      # melee reach
	ATTACK_COOLDOWN = 1.3

	def __init__(self, target=None, **kwargs):
		super().__init__(**kwargs)
		self.health = 20
		self.speed = 2
		self.target = target
		self.attack_cd = 0
		self.dying = False
		self.status = None
		self.status_timer = 0
		self.burn_dps = 0
		self.actor = Actor("assets/skeleton_walk.gltf")
		self.state = "none"
		self.actor.reparent_to(self)
		self.actor.setH(180)

		self.walk_sound = Audio("assets/skeleton_walk.wav", autoplay=False, loop=True, volume=0.4)
		# emerge from the ground: bury it below its resting height, then rise
		rest_y = self.y
		self.y = rest_y - 2.2
		self.emerging = True
		self.actor_state("idle")
		self.animate_y(rest_y, duration=1.1, curve=curve.out_expo)
		invoke(setattr, self, 'emerging', False, delay=1.1)

		SKELETONS.append(self)

	def hit(self, damage=10):           # called by a landed spell
		if self.dying or self.health <= 0:
			return
		self.health -= damage

	def apply_status(self, status, duration):           # a spell's "apply" effect
		if self.dying or self.health <= 0:
			return
		self.status = status
		self.status_timer = duration
		self.burn_dps = 4 if status == 'burn' else 0
		self.actor.setColorScale(status_tint(status))

	def clear_status(self):
		self.status = None
		self.actor.setColorScale(color.white)

	def actor_state(self, new):

        	if new == self.state:
            		return

        	self.state = new
        	if new == 'walk':
            		self.walk_sound.play()                           # footsteps while tracking the player
        	else:
            		self.walk_sound.stop()
        	if new == 'attack':
            		self.actor.play('attack')                        # one shot, 0.8 s
        	else:
            		self.actor.loop(new)                             # 'walk' or 'idle'
        	if new == 'walk':
            		self.actor.set_play_rate(self.speed / 1.52, 'walk')   # keeps feet from sliding

	def update(self):
		if self.health <= 0:
			if not self.dying:
				self.dying = True
				self.die()
			return
		if self.status:
			self.status_timer -= time.dt
			if self.status == 'burn':
				self.health -= self.burn_dps * time.dt
			if self.status_timer <= 0:
				self.clear_status()

		if self.emerging or self.target is None or self.target.dead:
			return
		if self.status == 'freeze':                    # fully incapacitated while frozen
			self.actor_state("idle")
			return

		self.attack_cd = max(0, self.attack_cd - time.dt)

		dx = self.target.x - self.x
		dz = self.target.z - self.z
		dist = math.sqrt(dx * dx + dz * dz)
		if dist > self.CHASE_RADIUS:
			self.actor_state("idle")
			return

		target_yaw = math.degrees(math.atan2(dx, dz))
		diff = (target_yaw - self.rotation_y + 180) % 360 - 180
		self.rotation_y += diff * min(1, 8 * time.dt)

		if dist > self.ATTACK_RANGE:
			facing = max(0, math.cos(math.radians(diff)))   # turn first, then stride
			speed_mult = .45 if self.status == 'chill' else 1
			self.position += self.forward * self.speed * speed_mult * facing * time.dt
			resolve_collisions(self, .4)
			self.actor_state("walk")
		elif self.attack_cd <= 0:
			self.state = "none"          # clear so the one-shot 'attack' clip replays
			self.actor_state("attack")
			self.attack_cd = self.ATTACK_COOLDOWN
			invoke(self.swing, delay=.4)   # damage lands mid-swing, not on the first frame

	def swing(self):
		if self.health <= 0 or self.target is None or self.target.dead:
			return
		dx = self.target.x - self.x
		dz = self.target.z - self.z
		if math.sqrt(dx * dx + dz * dz) <= self.ATTACK_RANGE * 1.4:
			self.target.hit()

	def die(self):
        	if self.target is not None:
            		self.target.kills += 1
        	self.collider = None
        	self.walk_sound.stop()
        	self.actor.stop()
        	self.actor.hide()                                     # swap the mesh for a burst of bone fragments
        	self.target.mana += 5
        	Audio("assets/enemydie.mp3", autoplay=True, auto_destroy=True)

        	bone_color = color.hex('#d8cdb0')
        	for _ in range(14):
            		bone = Entity(model='cube', color=bone_color, scale=random.uniform(.08, .22),
                		position=self.world_position + Vec3(0, 1, 0))
            		direction = Vec3(random.uniform(-1, 1), 0, random.uniform(-1, 1)).normalized()
            		burst = bone.position + Vec3(0, random.uniform(1.2, 2.6), 0) + direction * 1.2
            		land = bone.position + direction * random.uniform(1.5, 3.5)
            		bone.animate_position(burst, duration=.25, curve=curve.out_quad)
            		bone.animate_position(land, duration=.55, delay=.25, curve=curve.in_quad)   # arc down & outward
            		bone.animate_rotation(Vec3(random.uniform(360, 900), random.uniform(360, 900), random.uniform(360, 900)), duration=.8)
            		destroy(bone, delay=1.6)

        	destroy(self, delay=1.8)

class Snowfall(Entity):
    def __init__(self, count=400, radius=15, height=10, wind=Vec3(1.5, 0, .5)):
        super().__init__()
	#wind is our super unit vec
	#assign values
        self.radius, self.height, self.wind = radius, height, wind
        self.flakes = []
	#make flakes
	#generate an entity each time

        for _ in range(count):
            f = Entity(parent=self, model='quad', billboard=True, color=color.white,
                       scale=random.uniform(.03, .07))
	#generate a snowflake that falls in front of the camera at a random uniform size anywhere
            f.fall = random.uniform(2, 4)
            self.respawn(f, anywhere=True)
	    #let ir respawn
            self.flakes.append(f)

    def respawn(self, f, anywhere=False):
	#reset its position away from the camera (c) somehere randomly away
        c = camera.world_position
        f.position = Vec3(c.x + random.uniform(-self.radius, self.radius),
                          c.y + (random.uniform(-2, self.height) if anywhere else self.height),
                          c.z + random.uniform(-self.radius, self.radius))

    def update(self):
        c = camera.world_position
        for f in self.flakes:
            f.position += (self.wind + Vec3(0, -f.fall, 0)) * time.dt
            off = f.position - c
            if f.y < c.y - 3 or abs(off.x) > self.radius or abs(off.z) > self.radius:
                self.respawn(f)




class DeadTree(Entity):
	RADIUS = .35   # blocker radius per unit of scale -- exposed so the spawner can space these out

	def __init__(self, **kwargs):
		super().__init__(model=None, **kwargs)
		bark = color.hex('#241c16')
		trunk_height = random.uniform(2.2, 3.6)
		Entity(parent=self, model='cube', color=bark,
			scale=(.16, trunk_height, .16),
			position=(0, trunk_height / 2, 0))

		for _ in range(random.randint(3, 6)):            # bare, jagged branches
			length = random.uniform(.5, 1.3)
			Entity(parent=self, model='cube', color=bark,
				scale=(.07, length, .07),
				origin_y=-.5,                             # pivot at the base so it tilts outward, not through the trunk
				position=(0, random.uniform(trunk_height * .4, trunk_height * .95), 0),
				rotation=(random.uniform(25, 65), random.uniform(0, 360), 0))

		self.rotation_y = random.uniform(0, 360)
		OBSTACLES.append((self.x, self.z, self.RADIUS * self.scale_x))
		# (no flatten_strong() -- see the note on Rock below; it's not safe for any of these)


class Rock(Entity):
	RADIUS = .6

	def __init__(self, **kwargs):
		super().__init__(model=None, **kwargs)
		stone = color.hex('#565a62')
		for _ in range(random.randint(2, 4)):            # a few overlapping lumps per rock cluster
			Entity(parent=self, model='icosphere', color=stone,
				position=(random.uniform(-.3, .3), random.uniform(0, .15), random.uniform(-.3, .3)),
				scale=random.uniform(.25, .6),
				rotation=(random.uniform(0, 360), random.uniform(0, 360), random.uniform(0, 360)))
		self.rotation_y = random.uniform(0, 360)
		OBSTACLES.append((self.x, self.z, self.RADIUS * self.scale_x))
		# These used to call self.flatten_strong() (merge each cluster's children into one draw
		# call, for performance). Turned out to be the cause of exactly the "giant shapes blocking
		# everything" bug: confirmed with a fixed random seed, identical map, flatten_strong() the
		# only thing toggled -- with it, scattered terrain randomly bakes into a single enormous,
		# mangled mesh; without it, the same map renders correctly. Removed everywhere it was used.


class Cabin(Entity):
	"""A derelict one-room cabin, built from cubes like the rest of the scenery."""
	RADIUS = 1.7

	def __init__(self, **kwargs):
		super().__init__(model=None, **kwargs)
		wood = color.hex('#3b2e22')
		dark_wood = color.hex('#211a13')
		roof = color.hex('#1a1922')
		w, d, h = 2.6, 2.2, 1.8

		Entity(parent=self, model='cube', color=wood, scale=(w, h, d), position=(0, h / 2, 0))        # walls
		Entity(parent=self, model='cube', color=dark_wood, scale=(.7, 1.15, .08),
			position=(0, .58, d / 2 + .04))                                                            # door
		Entity(parent=self, model='cube', color=dark_wood, scale=(.5, .5, .08),
			position=(-w / 2 + .1, h - .55, d / 2 + .04))                                               # boarded window
		# peaked roof: two panels, each hinged at its own eave (origin at the base-back corner of the
		# panel) and tilted up to meet at a shared ridge above the middle of the building. (The
		# previous version had the tilt backwards -- panels dove through the wall into the ground
		# instead of rising to a peak; verified the fix with an isolated, axis-labeled render.)
		roof_overhang = .35
		roof_rise = .9
		roof_run = d / 2 + roof_overhang
		roof_length = math.hypot(roof_run, roof_rise)
		roof_angle = math.degrees(math.atan2(roof_rise, roof_run))
		for side in (-1, 1):
			Entity(parent=self, model='cube', color=roof, scale=(w + 2 * roof_overhang, .12, roof_length),
				origin=(0, -.5, -.5), position=(0, h, side * d / 2), rotation=(-roof_angle, 0, 0))

		self.rotation_y = random.uniform(0, 360)
		OBSTACLES.append((self.x, self.z, self.RADIUS * self.scale_x))


class Gravestone(Entity):
	RADIUS = .3

	def __init__(self, **kwargs):
		super().__init__(model=None, **kwargs)
		stone = color.hex('#6b6f76')
		height = random.uniform(.5, .8)
		Entity(parent=self, model='cube', color=stone, scale=(.45, height, .12), position=(0, height / 2, 0))
		Entity(parent=self, model='icosphere', color=stone, scale=(.45, .22, .12), position=(0, height, 0))  # rounded top

		self.rotation_y = random.uniform(0, 360)
		self.rotation_z = random.uniform(-7, 7)   # weathered, leaning slightly
		OBSTACLES.append((self.x, self.z, self.RADIUS * self.scale_x))


class SnowMound(Entity):
	def __init__(self, **kwargs):
		super().__init__(model='icosphere', color=color.rgb(233, 240, 250), **kwargs)
		self.scale = (random.uniform(1.2, 2.6), random.uniform(.25, .55), random.uniform(1.2, 2.6))
		self.rotation_y = random.uniform(0, 360)


class Mountain(Entity):
	"""A cluster of oversized, snow-capped rock peaks -- used to ring the edge of the map."""
	RADIUS = 6
	VISIBLE_RANGE = 22   # the camera is orthographic, so distant objects DON'T shrink or get smaller
	                     # with distance like they would in perspective -- a 17-unit-tall mountain
	                     # looks exactly as huge whether it's 5 units away or 50. Left alone, every
	                     # mountain in the whole ring would loom over the view no matter where the
	                     # player stood. Hiding ones the player isn't actually near keeps them a
	                     # border you walk up to, not a wall that blocks the view from the center.

	def __init__(self, target=None, **kwargs):
		super().__init__(model=None, **kwargs)
		self.target = target
		rock = color.hex('#454a54')
		snow = color.hex('#eef2f9')                       # bright cap so the border reads clearly at a distance
		for _ in range(random.randint(3, 5)):
			h = random.uniform(9, 17)
			# keep peaks tucked close to center -- offset + radius must stay inside RADIUS, or the
			# visual silhouette sprawls past its own collision circle and into the walkable interior
			px, pz = random.uniform(-1.3, 1.3), random.uniform(-1.3, 1.3)
			Entity(parent=self, model='icosphere', color=rock,
				position=(px, h * .3, pz),
				scale=(random.uniform(2.2, 3.8), h, random.uniform(2.2, 3.8)))
			Entity(parent=self, model='icosphere', color=snow,
				position=(px, h * .72, pz),
				scale=(random.uniform(1.0, 1.8), h * .4, random.uniform(1.0, 1.8)))
		self.rotation_y = random.uniform(0, 360)
		OBSTACLES.append((self.x, self.z, self.RADIUS * self.scale_x))

	def update(self):
		if self.target is None:
			return
		near = math.hypot(self.target.x - self.x, self.target.z - self.z) <= self.VISIBLE_RANGE
		if near != self.visible:            # avoid poking the node every single frame once settled
			self.visible = near


class Chest(Entity):
	UNLOCK_SKULLS = Bobcat.KILLS_TO_WIN   # ten skulls, same count the HUD/sign advertise
	INTERACT_RANGE = 2.2
	RADIUS = .75

	def __init__(self, target=None, **kwargs):
		super().__init__(model=None, **kwargs)
		self.target = target
		self.locked = True
		self.player_in_range = False
		self.rotation_y = 180   # flipped to face the other way

		wood = color.hex('#5c3c22')
		trim = color.hex('#caa43d')
		self.base = Entity(parent=self, model='cube', color=wood, scale=(1.1, .5, .75), position=(0, .25, 0))
		Entity(parent=self.base, model='cube', color=trim, scale=(1.03, .12, 1.03), position=(0, .5, 0))  # trim band
		self.lid = Entity(parent=self, model='cube', color=wood, scale=(1.1, .4, .75),
			origin=(0, -.5, -.5), position=(0, .5, -.375))   # hinged along the back-bottom edge

		self.glow = PointLight(parent=self, position=(0, 1.2, 0), color=color.hex('#ffcf7a'))  # emanating light

		self.sign = Text(parent=self, text='Ten skulls to leave', billboard=True, origin=(0, 0),
			position=(0, 1.5, 0), scale=22, color=color.hex('#ffcf7a'), background=True)

		OBSTACLES.append((self.x, self.z, self.RADIUS * self.scale_x))

	def update(self):
		if not self.locked or self.target is None or self.target.dead:
			return
		dx = self.target.x - self.x
		dz = self.target.z - self.z
		self.player_in_range = math.hypot(dx, dz) <= self.INTERACT_RANGE

		if self.player_in_range and held_keys['e'] and self.target.kills >= self.UNLOCK_SKULLS:
			self.unlock()

	def unlock(self):
		self.locked = False
		self.lid.animate('rotation_x', -110, duration=.6, curve=curve.out_back)   # lid pops open
		self.glow.animate('color', color.hex('#fff6d9'), duration=.6)            # the light flares brighter
		self.target.win()                                                       # this chest IS the way out


class Floor(Entity):
	def __init__(self, **kwargs):
		ground_tex = load_texture('assets/snow_ground.png')
		super().__init__(model='plane',
			scale=(100,1,100),
			texture='snow_ground.png',
			texture_scale=(20, 20),
		**kwargs)
		self.color = color.hex('#9aa6ba')   # dim the snow itself -- it's the brightest thing on screen at night
		self.width = 100
		self.height = 100


if __name__ == "__main__":
    app = Ursina(fullscreen = True)

    # ursina sizes the window via a float ("win-size 1344.0 840.0"), which Panda3D's config
    # parser rejects (logged as "Invalid integer value for ConfigVariable win-size") -- it
    # falls back to its own default window instead of the one ursina asked for, which means
    # the resize callback that normally fits camera.ui's lens to the window never fires. Its
    # film size is left at Panda's raw default (1x1) instead of the real window-scaled size,
    # which squashes EVERY screen-space UI element (Text, camera.ui Entities) down to roughly
    # 1/20th scale and off in a corner -- effectively invisible. Apply it ourselves.
    camera.ui_lens.set_film_size(camera.ui_size * .5 * window.aspect_ratio, camera.ui_size * .5)

    Text.default_font = 'assets/ChicagoFLF.ttf'   # a real pixel-era font instead of Arial/OpenSans

    GRIMOIRE = load_etched_spells()   # hotkey -> precompiled spell

    simplepbr.init(enable_fog=True)   # fog is OFF by default in simplepbr -- without this, fog_color/fog_density below do nothing
    sky_tex = load_texture('assets/snow_sky.png')
   
    background = Audio("assets/background.mp3")
    background.play()


    scene.fog_color = color.hex('#0d1320')   # night: near-black navy instead of white-blue
    # simplepbr's fog is plain exponential (factor = exp(-distance*density)); it ignores
    # Panda's "linear" mode entirely, so this has to be a single density, not a (start, end)
    # range. The orthographic camera sits a FIXED ~50 units from the player no matter how
    # zoomed-in the view is (fov only changes apparent size, not real distance), so this
    # density noticeably darkens the whole zoomed-in view, not just distant scenery -- and
    # it's crushed to near-black well before the far side of the mountain border.
    scene.fog_density = 0.028

    camera.orthographic = True
    camera.fov = 8

    AmbientLight(color=color.hex('#0a0e1c'))                  # dim cool fill so shadow sides aren't pure black
    # shadows=False: with shadows on, Panda's per-frame render/transform-state garbage collection
    # (ShowBase's "garbageCollectStates" task) gets dramatically more expensive whenever a lot of
    # large terrain sits near the shadow-casting light -- which happens any time the player gets
    # close to the mountain border. Profiled it directly: that one task went from ~1ms/frame to
    # 30-70ms/frame near the mountains (confirmed via cProfile), while the actual GPU render time
    # barely changed -- so it's state bookkeeping, not fill-rate. Reproducible ~12-20fps dips near
    # the border vs. a steady ~80fps elsewhere, gone the moment shadows are off.
    DirectionalLight(rotation=(55, -35, 0), color=color.hex('#232c4d'), shadows=False)  # dim bluish "moonlight"

    Sky(texture=sky_tex, color=color.hex('#1b2740'))          # tint the sky dark for night


    cam_pivot = Entity(rotation=(35.264, 45, 0))   # true isometric angles. (30, 45) for the "game iso" look
    camera.parent = cam_pivot
    camera.position = (0, 0, -50)       # distance only affects clipping in ortho, not size
    camera.rotation = (0, 0, 0)

    #EditorCamera()
    bobby = Bobcat()
    Floor()
    Snowfall()

    # mountains first: everything placed after this naturally keeps clear of the border too,
    # since find_clear_spot/spot_is_clear check against the whole (growing) OBSTACLES list.
    MOUNTAIN_RING = 46                     # a jagged ring of peaks around the edge of the playable area --
    mountain_count = 26                    # kept tight to the ring (see Mountain) so they stay a border,
    for i in range(mountain_count):        # not something that sprawls into and blocks the interior view
        angle = math.radians(360 / mountain_count * i + random.uniform(-6, 6))
        rad = MOUNTAIN_RING + random.uniform(-2, 3)
        Mountain(position=(rad * math.sin(angle), 0, rad * math.cos(angle)),
                 scale=random.uniform(.8, 1.2), target=bobby)
        # (mountains are meant to pack together into a solid border -- no spacing check here)

    for _ in range(90):
        scale = random.uniform(.8, 1.5)
        spot = find_clear_spot(DeadTree.RADIUS * scale, span=45, clearing=8)
        if spot:
            DeadTree(position=(spot[0], 0, spot[1]), scale=scale)

    for _ in range(70):
        scale = random.uniform(.6, 1.3)
        spot = find_clear_spot(Rock.RADIUS * scale, span=43, clearing=6)
        if spot:
            Rock(position=(spot[0], 0, spot[1]), scale=scale)

    for _ in range(6):
        scale = random.uniform(.85, 1.2)
        spot = find_clear_spot(Cabin.RADIUS * scale, span=40, clearing=9)
        if spot:
            Cabin(position=(spot[0], 0, spot[1]), scale=scale)

    for _ in range(30):
        scale = random.uniform(.8, 1.3)
        spot = find_clear_spot(Gravestone.RADIUS * scale, span=43, clearing=5)
        if spot:
            Gravestone(position=(spot[0], 0, spot[1]), scale=scale)

    for _ in range(60):                    # purely decorative, no collider -- fine to overlap anything
        x = random.uniform(-43, 43)
        z = random.uniform(-43, 43)
        if x * x + z * z < 5 * 5:
            continue
        SnowMound(position=(x, -.15, z))

    skeletons = []
    for _ in range(50):
        spot = find_clear_spot(.6, span=40, clearing=10)   # .6 ~= a skeleton's own collision radius
        if spot:
            skeletons.append(Skeleton(position=(spot[0], 0.5, spot[1]), target=bobby))

    # the chest: close to the bobcat and guaranteed reachable, same spacing rule as everything else
    spot = find_clear_spot(Chest.RADIUS, span=9, clearing=4, center_x=bobby.x, center_z=bobby.z, tries=60)
    if spot is None:                       # last resort if the area right around spawn is unusually packed
        spot = (bobby.x + 10, bobby.z)
    chest = Chest(position=(spot[0], 0, spot[1]), target=bobby)

    def skull_icon(position):                     # small bone-colored skull: circle + two eye sockets
        bone, dark = color.hex('#e8e2cf'), color.hex('#17140f')
        icon = Entity(parent=camera.ui, position=position)
        Entity(parent=icon, model='circle', color=bone, scale=.034)
        Entity(parent=icon, model='quad', color=dark, scale=(.009, .012), position=(-.011, -.002, -.01))
        Entity(parent=icon, model='quad', color=dark, scale=(.009, .012), position=(.011, -.002, -.01))
        return icon

    def mana_icon(position):                       # little blue mana crystal
        return Entity(parent=camera.ui, model='diamond', color=color.hex('#5fa8ff'),
                       position=position, scale=.036)

    HUD_POS = window.top_left + Vec2(.03, -.03)
    health_bar_bg = Entity(parent=camera.ui, model='quad', color=color.hex('#2a2a2a'),
                            position=HUD_POS, origin=(-.5, .5), scale=(.22, .03))
    health_bar_fg = Entity(parent=camera.ui, model='quad', color=color.red,
                            position=HUD_POS, origin=(-.5, .5), scale=(.22, .03))

    skulls_icon = skull_icon(HUD_POS + Vec2(.017, -.062))
    skulls_text = Text(text=f'0/{Bobcat.KILLS_TO_WIN}', position=HUD_POS + Vec2(.04, -.052),
                        scale=1.4, color=color.hex('#d8cdb0'), background=True)

    manas_icon = mana_icon(HUD_POS + Vec2(.017, -.1))
    mana_text = Text(text='0/50', position=HUD_POS + Vec2(.04, -.09),
                      scale=1.4, color=color.hex('#9ecbff'), background=True)

    death_fade = Entity(parent=camera.ui, model='quad', color=color.black, scale=(40, 40), z=.1, alpha=0)
    win_fade = Entity(parent=camera.ui, model='quad', color=color.black, scale=(40, 40), z=.1, alpha=0)

    def handle_death():
        death_fade.animate('alpha', 1, duration=1.8, delay=.4, curve=curve.in_quad)
        invoke(application.quit, delay=4)   # let the fade + "YOU DIED" play out, then close the game
    bobby.on_death = handle_death

    def handle_win():
        win_fade.animate('alpha', 1, duration=1.8, delay=.4, curve=curve.in_quad)
        invoke(application.quit, delay=4)   # let the fade + "YOU WIN" play out, then close the game
    bobby.on_win = handle_win

    chest_prompt = Text(text='', position=(0, -.3), origin=(0, 0), scale=1.3,
                         color=color.hex('#ffcf7a'), background=True, enabled=False)
    death_text = Text(text='YOU DIED', position=(0, .15), origin=(0, 0), scale=3,
                       color=color.red, enabled=False)
    win_text = Text(text='YOU WIN', position=(0, .15), origin=(0, 0), scale=3,
                     color=color.hex('#ffd24a'), enabled=False)

    # a reminder of what's bound to what, built straight from the grimoire -- edit the json, this updates itself
    spellbook_hint = Text(
        text='   '.join(f'[{k.upper()}] {v["name"]}' for k, v in GRIMOIRE.items()),
        position=window.bottom_left + Vec2(.03, .03), scale=1, color=color.hex('#b9a8e0'), background=True)
    cast_text = Text(text='', position=(0, -.42), origin=(0, 0), scale=1.6,
                      color=color.hex('#c08bff'), background=True, enabled=False)

    FOLLOW_SPEED = 5
    LOOK_HEIGHT = 0.5
    SCALE = 1

    def input(key):
        if key in GRIMOIRE:
            bobby.cast(key)

    def follow_camera():
        target = bobby.world_position + Vec3(0, LOOK_HEIGHT * SCALE, 0)
        cam_pivot.position = lerp(cam_pivot.position, target, min(1, FOLLOW_SPEED * time.dt))

    gameplay_hud = [health_bar_bg, health_bar_fg, skulls_icon, skulls_text, manas_icon, mana_text,
                    spellbook_hint, chest_prompt, cast_text]

    def update_hud():
        death_text.enabled = bobby.dead
        win_text.enabled = bobby.won
        if bobby.dead or bobby.won:               # just the fade + "YOU DIED"/"YOU WIN" from here on
            for e in gameplay_hud:
                e.enabled = False
            return

        health_bar_fg.scale_x = .22 * max(bobby.health, 0) / Bobcat.MAX_HEALTH
        skulls_text.text = f'{bobby.kills}/{Bobcat.KILLS_TO_WIN}'
        mana_text.text = f'{int(bobby.mana)}/{bobby.MAX_MANA}'

        cast_text.enabled = bobby.last_cast_timer > 0
        if cast_text.enabled:
            cast_text.text = f'Cast: {bobby.last_cast}'

        if chest.locked and chest.player_in_range:
            chest_prompt.enabled = True
            if bobby.kills >= Chest.UNLOCK_SKULLS:
                chest_prompt.text = '[E] Open the chest and leave'
            else:
                chest_prompt.text = f'Need {Chest.UNLOCK_SKULLS} skulls to leave ({bobby.kills}/{Chest.UNLOCK_SKULLS})'
        else:
            chest_prompt.enabled = False

    while True:
         follow_camera()
         update_hud()
         app.step()
