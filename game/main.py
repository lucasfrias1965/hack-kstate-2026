from ursina import *
from pathlib import Path
from direct.actor.Actor import Actor
from panda3d.core import Filename
import simplepbr


class Bobcat(Entity):
	def __init__(self, **kwargs):
		super().__init__(**kwargs)
		self.actor = Actor("assets/bobcat_walk.glb")
		self.actor.reparent_to(self)
		self.state = "none"
		self.sprint = 2.0
		self.actor.setH(180)
		self.actor_state("idle")



	def actor_state(self, new):
		if new == self.state:
			return
		self.state = new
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
		d = self.input_direction()
		if d is None:
			self.actor_state("idle")
			return

		hurry = self.sprint if held_keys['shift'] else 1
		target_yaw = math.degrees(math.atan2(d.x, d.z))
		diff = (target_yaw - self.rotation_y + 180) % 360 - 180
		self.rotation_y += diff * min(1, 8 * time.dt)

		facing = max(0, math.cos(math.radians(diff)))   # turn first, then stride
		self.position += self.forward * 4 * hurry * facing * self.scale_x * time.dt

		self.actor_state("walk")
		self.actor.setPlayRate(hurry * max(facing, 0.35), "walk")	
class Skeleton(Entity):
	def __init__(self, **kwargs):
		super().__init__(**kwargs)
		self.health = 10
		self.speed = 2
		self.x = 0
		self.y = 0.5
		self.actor = Actor("assets/skeleton_walk.gltf")
		self.state = "none"			
		self.actor.reparent_to(self)
		
	def actor_state(self, new):

        	if new == self.state:
            		return

        	self.state = new
        	if new == 'attack':
            		self.actor.play('attack')                        # one shot, 0.8 s
        	else:
            		self.actor.loop(new)                             # 'walk' or 'idle'
        	if new == 'walk':
            		self.actor.set_play_rate(self.speed / 1.52, 'walk')   # keeps feet from sliding

	def die(self):
        	self.collider = None
        	self.actor.stop()
        	self.animate('rotation_x', -90, duration=.35, curve=curve.in_quad)   # topple backward
        	destroy(self, delay=2)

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




class Floor(Entity):
	def __init__(self, **kwargs):
		ground_tex = load_texture('assets/snow_ground.png')
		super().__init__(model='plane',
			scale=(100,1,100),
			texture='snow_ground.png',
			texture_scale=(20, 20),
		**kwargs)
		self.color = color.white
		self.width = 100
		self.height = 100


if __name__ == "__main__":
    app = Ursina()
    simplepbr.init()
    sky_tex = load_texture('assets/snow_sky.png')

    scene.fog_color = color.hex('#e6ebf2')   # snowy white-blue
    scene.fog_density = 0.1

    camera.orthographic = True
    camera.fov = 6


    Sky(texture=sky_tex)


    cam_pivot = Entity(rotation=(35.264, 45, 0))   # true isometric angles. (30, 45) for the "game iso" look
    camera.parent = cam_pivot
    camera.position = (0, 0, -50)       # distance only affects clipping in ortho, not size
    camera.rotation = (0, 0, 0)

    #EditorCamera()
    skel = Skeleton()
    skel.actor_state("walk")
    bobby = Bobcat()
    Floor()
    Snowfall()

    FOLLOW_SPEED = 5
    LOOK_HEIGHT = 0.5
    SCALE = 1

    def follow_camera():
        target = bobby.world_position + Vec3(0, LOOK_HEIGHT * SCALE, 0)
        cam_pivot.position = lerp(cam_pivot.position, target, min(1, FOLLOW_SPEED * time.dt))




    while True:
         follow_camera()
         app.step()
