--!strict
local Players = game:GetService("Players")
local UserInputService = game:GetService("UserInputService")

local player = Players.LocalPlayer
local character = player.Character or player.CharacterAdded:Wait()
local humanoid = character:WaitForChild("Humanoid") :: Humanoid

local JUMP_POWER = 1.4
local MAX_AIR_JUMPS = 1

local airJumps = 0

local function resetAirJumps()
	airJumps = 0
end

humanoid.StateChanged:Connect(function(_, newState)
	if newState == Enum.HumanoidStateType.Landed then
		resetAirJumps()
	end
end)

UserInputService.JumpRequest:Connect(function()
	if humanoid:GetState() == Enum.HumanoidStateType.Freefall then
		if airJumps < MAX_AIR_JUMPS then
			airJumps += 1
			humanoid:ChangeState(Enum.HumanoidStateType.Jumping)
		end
	end
end)

player.CharacterAdded:Connect(function(char)
	character = char
	humanoid = char:WaitForChild("Humanoid") :: Humanoid
	resetAirJumps()
	humanoid.StateChanged:Connect(function(_, newState)
		if newState == Enum.HumanoidStateType.Landed then
			resetAirJumps()
		end
	end)
end)
