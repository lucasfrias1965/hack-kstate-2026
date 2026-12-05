from ursina import *


class Skeleton(Entity):
	def __init__(self):
		self.health = 10
		self.x = 0
		self.y = 0
		self.actor = Actor(MODEL_PATH)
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
            		self.actor.set_play_rate(self.speed / CLIP_SPEED, 'walk')   # keeps feet from sliding

	def die(self):
        	self.collider = None
        	self.actor.stop()
        	self.animate('rotation_x', -90, duration=.35, curve=curve.in_quad)   # topple backward
        	destroy(self, delay=2)
	



if __name__ == "__main__":
    skel = Skeleton()
    skel.actor_state()
    app = ursina.Ursina()
    app.run()
