import { Controller, Get, Post, Put, Delete, Body, Param, ParseIntPipe, Req, ForbiddenException } from '@nestjs/common';
import { ApiTags, ApiOperation, ApiBearerAuth } from '@nestjs/swagger';
import { UserService } from '../../domain/services/user.service';
import { UserRole } from '../../domain/entities/user.entity';
import { CreateUserDto, UpdateUserDto } from '../../application/dto/user.dto';

@ApiTags('Users')
@ApiBearerAuth()
@Controller('users')
export class UserController {
  constructor(private readonly userService: UserService) {}

  @Get()
  @ApiOperation({ summary: 'Obtener todos los usuarios' })
  findAll() {
    return this.userService.findAll();
  }

  @Get(':id')
  @ApiOperation({ summary: 'Obtener usuario por ID' })
  findOne(@Param('id', ParseIntPipe) id: number) {
    return this.userService.findOne(id);
  }

  @Post()
  @ApiOperation({ summary: 'Crear un nuevo usuario' })
  create(@Body() dto: CreateUserDto, @Req() req: any) {
    this.onlyAdminTouchesAdmins(req, (dto as any).role);
    return this.userService.create(dto);
  }

  @Put(':id')
  @ApiOperation({ summary: 'Actualizar usuario por ID' })
  async update(@Param('id', ParseIntPipe) id: number, @Body() dto: UpdateUserDto, @Req() req: any) {
    this.onlyAdminTouchesAdmins(req, (dto as any).role, (await this.userService.findOne(id) as any)?.role);
    return this.userService.update(id, dto);
  }

  @Delete(':id')
  @ApiOperation({ summary: 'Desactivar usuario' })
  async remove(@Param('id', ParseIntPipe) id: number, @Req() req: any) {
    this.onlyAdminTouchesAdmins(req, undefined, (await this.userService.findOne(id) as any)?.role);
    return this.userService.remove(id);
  }

  /** Con el módulo Usuarios se gestionan usuarios, pero nadie que no sea administrador crea, cambia ni quita administradores */
  private onlyAdminTouchesAdmins(req: any, newRole?: string, currentRole?: string) {
    if (req?.user?.role === UserRole.ADMIN) return;
    if (newRole === UserRole.ADMIN || currentRole === UserRole.ADMIN) {
      throw new ForbiddenException('Solo un administrador puede crear o modificar administradores');
    }
  }
}
